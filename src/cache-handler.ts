/**
 * Next.js cache handler backed by ioredis with Sentinel support.
 *
 * Redis is treated as an opportunistic cache — the filesystem fallback is
 * always available. A circuit-breaker (cooldown after N consecutive errors)
 * prevents cascading failures when Redis is down.
 */

import type Redis from 'ioredis'
import { createRequire } from 'node:module'

import { DEFAULTS, KEY_PREFIXES } from './constants'
import { Logger } from './logger'
import { CacheSerializer } from './serializer'
import { RedisClientManager } from './client-manager'
import type { CacheState } from './client-manager'

const require = createRequire(import.meta.url)

interface CacheEntry {
  lastModified: number
  value: unknown
  tags: string[]
}

/** Next.js 16 cache control for page, route and image entries (seconds). */
interface CacheControl {
  revalidate?: number | false
  expire?: number
}

interface CacheContext {
  tags?: string[]
  cacheControl?: CacheControl
  [key: string]: unknown
}

interface CacheData {
  kind?: string
  headers?: Record<string, string>
  tags?: string[]
  revalidate?: number
  [key: string]: unknown
}

interface FallbackHandler {
  get(cacheKey: string, ctx: unknown): Promise<unknown>
  set(cacheKey: string, data: unknown, ctx: unknown): Promise<void>
  revalidateTag?(tags: string | string[], durations?: unknown): Promise<void>
  resetRequestCache?(): void
}

export class IoRedisCacheHandler {
  private readonly logger: Logger
  private readonly clientManager: RedisClientManager
  private readonly keyPrefix: string
  private readonly state: CacheState
  private fallbackHandler: FallbackHandler | null = null

  constructor(ctx: unknown) {
    this.logger = Logger.getInstance()
    this.clientManager = RedisClientManager.getInstance()
    this.keyPrefix = process.env.REDIS_CACHE_PREFIX || DEFAULTS.KEY_PREFIX
    this.state = this.clientManager.getCacheState()

    try {
      // Dynamic require — Next.js internal, not available as ESM.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const FileSystemCache = require('next/dist/server/lib/incremental-cache/file-system-cache').default
      this.fallbackHandler = new FileSystemCache(ctx)
    } catch (error) {
      this.logger.error('[Cache] Failed to initialize filesystem fallback:', error)
    }
  }

  // ---------------------------------------------------------------------------
  // Client selection.
  // ---------------------------------------------------------------------------

  /**
   * Whether Redis should be attempted for the current operation.
   * Automatically exits cooldown after COOLDOWN_MS has elapsed.
   */
  private shouldUseRedis(): boolean {
    if (!this.state.redisAvailable) {
      if (Date.now() - this.state.lastErrorTime > DEFAULTS.COOLDOWN_MS) {
        this.state.redisAvailable = true
        this.state.errorCount = 0
      } else {
        return false
      }
    }

    const master = this.clientManager.getMasterClient()
    const replica = this.clientManager.getReplicaClient()
    return master !== null || replica !== null
  }

  /** Prefer replica for reads, fall back to master. */
  private getReadClient(): Redis | null {
    const replica = this.clientManager.getReplicaClient()
    if (replica && replica.status === 'ready') {
      return replica
    }

    const master = this.clientManager.getMasterClient()
    if (master && master.status === 'ready') {
      return master
    }

    return null
  }

  /** Writes must go through the master. */
  private getWriteClient(): Redis | null {
    const master = this.clientManager.getMasterClient()
    if (master && master.status === 'ready') {
      return master
    }

    return null
  }

  /** Prefer master for consistency-sensitive reads, fall back to replica. */
  private getConsistencyClient(): Redis | null {
    return this.getWriteClient() || this.getReadClient()
  }

  // ---------------------------------------------------------------------------
  // Error tracking / circuit-breaker.
  // ---------------------------------------------------------------------------

  private recordError(operation: string, error: unknown): void {
    this.state.errorCount++
    this.state.lastErrorTime = Date.now()

    const message = error instanceof Error ? error.message : String(error)
    const stats = this.clientManager.getStats()

    this.logger.error(`[Cache] ${operation} failed (${this.state.errorCount}/${DEFAULTS.ERROR_THRESHOLD}):`, message)
    this.logger.error(`[Cache] Client status - Master: ${stats.masterStatus}, Replica: ${stats.replicaStatus}`)

    if (this.state.errorCount >= DEFAULTS.ERROR_THRESHOLD) {
      this.logger.warn(`[Cache] ${DEFAULTS.ERROR_THRESHOLD} consecutive errors, entering cooldown for ${DEFAULTS.COOLDOWN_MS}ms`)
      this.state.redisAvailable = false
    }
  }

  private recordSuccess(): void {
    if (this.state.errorCount > 0) {
      this.state.errorCount = 0
    }
  }

  // ---------------------------------------------------------------------------
  // Tag helpers.
  // ---------------------------------------------------------------------------

  /**
   * Collect all cache tags from the data payload and context.
   * Returns a deduplicated array.
   */
  private extractTags(data: CacheData | null, ctx: CacheContext | undefined): string[] {
    const tags: string[] = []

    // Context tags.
    if (ctx && Array.isArray(ctx.tags)) {
      tags.push(...ctx.tags)
    }

    // APP_PAGE / APP_ROUTE header tags.
    if (data && (data.kind === 'APP_PAGE' || data.kind === 'APP_ROUTE')) {
      const headerTags = data.headers?.['x-next-cache-tags']
      if (typeof headerTags === 'string') {
        tags.push(...headerTags.split(',').map((t) => t.trim()))
      }
    }

    // FETCH tags.
    if (data && data.kind === 'FETCH' && Array.isArray(data.tags)) {
      tags.push(...data.tags)
    }

    return [...new Set(tags)]
  }

  /**
   * Determine the Redis TTL in seconds from the Next.js 16 cache metadata.
   *
   *   FETCH entries  → 2 × data.revalidate, so stale data can be served while revalidating.
   *   Other entries  → ctx.cacheControl.expire, after which Next.js no longer serves the entry.
   *
   * Missing or invalid values use DEFAULT_TTL_SECONDS. That is also the upper bound, so an
   * entry never outlives the tag revalidation timestamps written after it.
   */
  private calculateTTL(data: CacheData | null, ctx: CacheContext | undefined): number {
    let seconds: number | undefined

    if (data?.kind === 'FETCH') {
      seconds = typeof data.revalidate === 'number' ? data.revalidate * 2 : undefined
    } else {
      seconds = ctx?.cacheControl?.expire
    }

    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
      return DEFAULTS.DEFAULT_TTL_SECONDS
    }

    return Math.max(1, Math.floor(Math.min(seconds, DEFAULTS.DEFAULT_TTL_SECONDS)))
  }

  /** Return true if any tag has been revalidated after `lastModified`. */
  private async checkTagsRevalidated(tags: string[], lastModified: number): Promise<boolean> {
    if (tags.length === 0) {
      return false
    }

    try {
      const client = this.getConsistencyClient()

      if (!client) {
        return false
      }

      const pipeline = client.pipeline()
      for (const tag of tags) {
        pipeline.get(this.keyPrefix + KEY_PREFIXES.TAG_TIME + tag)
      }

      const results = await pipeline.exec()

      if (!results) {
        return false
      }

      for (const [err, timestamp] of results) {
        if (!err && timestamp && Number(timestamp) > lastModified) {
          return true
        }
      }

      return false
    } catch (error) {
      this.logger.error('[Cache] checkTagsRevalidated error:', error)
      return false
    }
  }

  // ---------------------------------------------------------------------------
  // Public API (Next.js cache handler interface).
  // ---------------------------------------------------------------------------

  async get(cacheKey: string, ctx?: CacheContext): Promise<{ lastModified: number; value: unknown } | null> {
    if (this.shouldUseRedis()) {
      const client = this.getReadClient()

      if (client) {
        try {
          const redisKey = this.keyPrefix + cacheKey
          const serialized = await client.get(redisKey)

          if (!serialized) {
            this.recordSuccess()
            this.logger.log(`[Cache] GET key="${cacheKey}" - MISS`)
            return null
          }

          const entry = CacheSerializer.deserialize(serialized) as CacheEntry | null

          if (!entry) {
            const writeClient = this.getWriteClient()
            if (writeClient) {
              writeClient.unlink(redisKey).catch(() => {})
            }
            this.logger.log(`[Cache] GET key="${cacheKey}" - INVALID`)
            return null
          }

          // Check tag freshness.
          if (entry.tags && entry.tags.length > 0) {
            const isStale = await this.checkTagsRevalidated(entry.tags, entry.lastModified)

            if (isStale) {
              const writeClient = this.getWriteClient()
              if (writeClient) {
                writeClient.unlink(redisKey).catch(() => {})
              }
              this.logger.log(`[Cache] GET key="${cacheKey}" - STALE (tags=[${entry.tags.join(', ')}])`)
              this.recordSuccess()
              return null
            }
          }

          this.recordSuccess()
          this.logger.log(`[Cache] GET key="${cacheKey}" - HIT via ${client.options.role || 'master'}`)

          return {
            lastModified: entry.lastModified,
            value: entry.value,
          }
        } catch (error) {
          this.recordError('get()', error)
        }
      }
    }

    if (this.fallbackHandler) {
      return this.fallbackHandler.get(cacheKey, ctx) as Promise<{ lastModified: number; value: unknown } | null>
    }

    return null
  }

  async set(cacheKey: string, data: CacheData | null, ctx?: CacheContext): Promise<void> {
    // Null data → delete.
    if (data === null) {
      if (this.shouldUseRedis()) {
        const client = this.getWriteClient()
        if (client) {
          try {
            await client.unlink(this.keyPrefix + cacheKey)
            this.logger.log(`[Cache] DELETE key="${cacheKey}" via master`)
            this.recordSuccess()
            return
          } catch (error) {
            this.recordError('set() delete', error)
          }
        }
      }

      if (this.fallbackHandler) {
        return this.fallbackHandler.set(cacheKey, data, ctx)
      }
      return
    }

    const tags = this.extractTags(data, ctx)
    const ttl = this.calculateTTL(data, ctx)

    const entry: CacheEntry = {
      lastModified: Date.now(),
      value: data,
      tags,
    }

    if (this.shouldUseRedis()) {
      const client = this.getWriteClient()

      if (client) {
        try {
          const serialized = CacheSerializer.serialize(entry)

          if (!serialized) {
            this.logger.log(`[Cache] Serialization failed for key="${cacheKey}", using fallback`)
            if (this.fallbackHandler) {
              return this.fallbackHandler.set(cacheKey, data, ctx)
            }
            return
          }

          const redisKey = this.keyPrefix + cacheKey
          const pipeline = client.pipeline()

          pipeline.setex(redisKey, ttl, serialized)

          for (const tag of tags) {
            const tagSetKey = this.keyPrefix + KEY_PREFIXES.TAGS + tag
            pipeline.sadd(tagSetKey, cacheKey)
            pipeline.expire(tagSetKey, ttl * DEFAULTS.TAG_SET_TTL_MULTIPLIER)
          }

          await pipeline.exec()
          this.logger.log(`[Cache] SET key="${cacheKey}" ttl=${ttl}s tags=[${tags.join(', ')}] via master`)
          this.recordSuccess()
          return
        } catch (error) {
          this.recordError('set()', error)
        }
      } else {
        this.logger.log(`[Cache] No write client available for key="${cacheKey}", using fallback`)
      }
    }

    if (this.fallbackHandler) {
      return this.fallbackHandler.set(cacheKey, data, ctx)
    }
  }

  async revalidateTag(tags: string | string[], _durations?: unknown): Promise<void> {
    const tagArray = Array.isArray(tags) ? tags : [tags]

    if (tagArray.length === 0) {
      return
    }

    if (this.shouldUseRedis()) {
      const client = this.getWriteClient()

      if (client) {
        try {
          const now = Date.now()

          // Gather all keys to delete via single pipeline roundtrip.
          const membersPipeline = client.pipeline()
          for (const tag of tagArray) {
            membersPipeline.smembers(this.keyPrefix + KEY_PREFIXES.TAGS + tag)
          }
          const membersResults = await membersPipeline.exec()

          const keysToDelete: string[] = []
          if (membersResults) {
            for (const [err, keys] of membersResults) {
              if (!err && keys) {
                keysToDelete.push(...(keys as string[]))
              }
            }
          }

          const uniqueKeys = [...new Set(keysToDelete)]

          // Atomic pipeline: timestamps + deletes + tag cleanup.
          const pipeline = client.pipeline()

          for (const tag of tagArray) {
            const tagTimeKey = this.keyPrefix + KEY_PREFIXES.TAG_TIME + tag
            pipeline.set(tagTimeKey, now.toString())
            pipeline.expire(tagTimeKey, DEFAULTS.DEFAULT_TTL_SECONDS)
          }

          if (uniqueKeys.length > 0) {
            pipeline.unlink(...uniqueKeys.map((k) => this.keyPrefix + k))
          }

          for (const tag of tagArray) {
            pipeline.del(this.keyPrefix + KEY_PREFIXES.TAGS + tag)
          }

          await pipeline.exec()

          this.logger.log(`[Cache] REVALIDATE tags=[${tagArray.join(', ')}] deleted ${uniqueKeys.length} entries via master`)
          this.recordSuccess()
          return
        } catch (error) {
          this.recordError('revalidateTag()', error)
        }
      } else {
        this.logger.log('[Cache] No write client available for revalidateTag, using fallback')
      }
    }

    if (this.fallbackHandler?.revalidateTag) {
      return this.fallbackHandler.revalidateTag(tags, _durations)
    }
  }

  resetRequestCache(): void {
    if (this.fallbackHandler?.resetRequestCache) {
      this.fallbackHandler.resetRequestCache()
    }
  }
}
