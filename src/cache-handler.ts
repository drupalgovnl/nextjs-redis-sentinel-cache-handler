/**
 * Next.js cache handler backed by ioredis with Sentinel support.
 *
 * Redis is treated as an opportunistic cache — the filesystem fallback is
 * always available. A circuit-breaker (cooldown after N consecutive errors)
 * prevents cascading failures when Redis is down.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type Redis from 'ioredis'

import { DEFAULTS, KEY_PREFIXES } from './constants'
import { parseBoolEnv, parseIntEnv } from './env'
import { Logger } from './logger'
import { CacheSerializer } from './serializer'
import { RedisClientManager } from './client-manager'
import type { CacheState } from './client-manager'

interface CacheEntry {
  lastModified: number
  value: unknown
  tags: string[]
}

interface CacheContext {
  tags?: string[]
  revalidate?: number
  [key: string]: unknown
}

interface CacheData {
  kind?: string
  headers?: Record<string, string>
  tags?: string[]
  revalidate?: number
  [key: string]: unknown
}

/** Shape returned by Next.js's FileSystemCache. */
interface FilesystemEntry {
  lastModified?: number
  value?: unknown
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
  /** Environment-scoped prefix, shared by every build (e.g. `rvo_www_prod:`). */
  private readonly envPrefix: string
  /** Build-scoped prefix used for entries and tag sets. */
  private readonly keyPrefix: string
  private readonly buildId: string | null
  private readonly fsFallbackOnMiss: boolean
  private readonly state: CacheState
  private fallbackHandler: FallbackHandler | null = null

  constructor(ctx: unknown) {
    this.logger = Logger.getInstance()
    this.clientManager = RedisClientManager.getInstance()
    this.state = this.clientManager.getCacheState()

    this.envPrefix = process.env.REDIS_CACHE_PREFIX || DEFAULTS.KEY_PREFIX
    this.buildId = IoRedisCacheHandler.resolveBuildId(ctx)
    this.keyPrefix = this.buildId ? `${this.envPrefix}${KEY_PREFIXES.BUILD}${this.buildId}:` : this.envPrefix
    this.fsFallbackOnMiss = parseBoolEnv(process.env.REDIS_CACHE_FS_FALLBACK_ON_MISS, DEFAULTS.FS_FALLBACK_ON_MISS)

    if (this.buildId) {
      this.logger.log(`[Cache] Build-scoped keys enabled (buildId="${this.buildId}", prefix="${this.keyPrefix}")`)
    } else {
      this.logger.warn(`[Cache] No build ID resolved, keys are not build-scoped (prefix="${this.keyPrefix}")`)
    }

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
  // Build identity.
  // ---------------------------------------------------------------------------

  /** Neutralize characters that would break Redis key structure or glob patterns. */
  private static sanitizeSegment(value: string): string {
    return value.replace(/[^A-Za-z0-9._-]/g, '_')
  }

  /**
   * Read the running build's ID from `<serverDistDir>/../BUILD_ID`. Next.js does
   * not pass `buildId` to cache handlers, but does pass `serverDistDir`.
   * Returns null when it cannot be determined (e.g. `next dev`).
   */
  private static resolveBuildId(ctx: unknown): string | null {
    const fromEnv = process.env.REDIS_CACHE_BUILD_ID?.trim()
    if (fromEnv) {
      return IoRedisCacheHandler.sanitizeSegment(fromEnv)
    }

    const serverDistDir = (ctx as { serverDistDir?: unknown } | undefined)?.serverDistDir
    if (typeof serverDistDir !== 'string' || serverDistDir.length === 0) {
      return null
    }

    try {
      const buildId = readFileSync(join(serverDistDir, '..', DEFAULTS.BUILD_ID_FILE), 'utf8').trim()
      return buildId ? IoRedisCacheHandler.sanitizeSegment(buildId) : null
    } catch {
      return null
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
   * Determine TTL in seconds based on revalidate settings.
   * Defaults to DEFAULT_TTL_SECONDS when no revalidate value is present.
   */
  private calculateTTL(data: CacheData | null, ctx: CacheContext | undefined): number {
    let revalidate: number | undefined

    if (data && data.kind === 'FETCH' && typeof data.revalidate === 'number') {
      revalidate = data.revalidate
    }

    if (!revalidate && ctx && typeof ctx.revalidate === 'number') {
      revalidate = ctx.revalidate
    }

    if (revalidate && Number.isFinite(revalidate) && revalidate > 0) {
      return Math.floor(revalidate * 2)
    }

    return IoRedisCacheHandler.defaultTtlSeconds()
  }

  /**
   * Baseline TTL for entries without a revalidate value. Superseded build
   * namespaces expire through this, so it is tunable per environment.
   */
  private static defaultTtlSeconds(): number {
    return parseIntEnv(process.env.REDIS_CACHE_TTL_SECONDS, DEFAULTS.DEFAULT_TTL_SECONDS)
  }

  /**
   * Not build-scoped: during a rolling deploy a revalidation issued by the old
   * build must also invalidate entries held by the new one.
   */
  private tagTimeKey(tag: string): string {
    return this.envPrefix + KEY_PREFIXES.TAG_TIME + tag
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
        pipeline.get(this.tagTimeKey(tag))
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
            return this.readFromFilesystem(cacheKey, ctx)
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

  /**
   * Serve this build's prerendered output when Redis has no entry. A build-scoped
   * namespace starts empty after every deploy, and Next.js keeps no filesystem
   * fallback of its own once a custom cacheHandler is configured.
   */
  private async readFromFilesystem(
    cacheKey: string,
    ctx: CacheContext | undefined,
  ): Promise<{ lastModified: number; value: unknown } | null> {
    if (!this.fsFallbackOnMiss || !this.fallbackHandler) {
      return null
    }

    let entry: FilesystemEntry | null = null

    try {
      entry = (await this.fallbackHandler.get(cacheKey, ctx)) as FilesystemEntry | null
    } catch (error) {
      this.logger.error(`[Cache] Filesystem fallback failed for key="${cacheKey}":`, error)
      return null
    }

    if (!entry || entry.value === undefined || entry.value === null) {
      return null
    }

    const lastModified = typeof entry.lastModified === 'number' ? entry.lastModified : Date.now()
    const tags = this.extractTags(entry.value as CacheData, ctx)

    // A revalidation unlinks the Redis entry but cannot touch the build output,
    // so without this the next miss would resurrect the retired HTML.
    if (tags.length > 0 && (await this.checkTagsRevalidated(tags, lastModified))) {
      this.logger.log(`[Cache] GET key="${cacheKey}" - FILESYSTEM STALE (tags=[${tags.join(', ')}])`)
      return null
    }

    this.logger.log(`[Cache] GET key="${cacheKey}" - HIT (filesystem)`)

    // Not awaited: populating Redis must not add latency to the response.
    void this.backfill(cacheKey, entry.value, tags, lastModified, ctx)

    return { lastModified, value: entry.value }
  }

  /** Replay a filesystem entry into Redis, preserving its original timestamp. */
  private async backfill(
    cacheKey: string,
    value: unknown,
    tags: string[],
    lastModified: number,
    ctx: CacheContext | undefined,
  ): Promise<void> {
    if (!this.shouldUseRedis()) {
      return
    }

    const client = this.getWriteClient()
    if (!client) {
      return
    }

    try {
      const ttl = this.calculateTTL(value as CacheData, ctx)
      await this.writeEntry(client, cacheKey, { lastModified, value, tags }, ttl)
      this.logger.log(`[Cache] BACKFILL key="${cacheKey}" ttl=${ttl}s from filesystem`)
    } catch (error) {
      this.logger.error(`[Cache] Backfill failed for key="${cacheKey}":`, error)
    }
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
          const written = await this.writeEntry(client, cacheKey, entry, ttl)

          if (!written) {
            this.logger.log(`[Cache] Serialization failed for key="${cacheKey}", using fallback`)
            if (this.fallbackHandler) {
              return this.fallbackHandler.set(cacheKey, data, ctx)
            }
            return
          }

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

  /**
   * Write an entry plus its tag-set memberships. Takes a prebuilt entry so the
   * back-fill can keep the original `lastModified` instead of resetting it.
   * @returns false when the payload could not be serialized.
   */
  private async writeEntry(client: Redis, cacheKey: string, entry: CacheEntry, ttl: number): Promise<boolean> {
    const serialized = CacheSerializer.serialize(entry)

    if (!serialized) {
      return false
    }

    const redisKey = this.keyPrefix + cacheKey
    const pipeline = client.pipeline()

    pipeline.setex(redisKey, ttl, serialized)

    for (const tag of entry.tags) {
      const tagSetKey = this.keyPrefix + KEY_PREFIXES.TAGS + tag
      pipeline.sadd(tagSetKey, cacheKey)
      pipeline.expire(tagSetKey, ttl * DEFAULTS.TAG_SET_TTL_MULTIPLIER)
    }

    await pipeline.exec()
    return true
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

          // The unlink above only clears this build's entries; other builds
          // detect staleness through these markers.
          for (const tag of tagArray) {
            const tagTimeKey = this.tagTimeKey(tag)
            pipeline.set(tagTimeKey, now.toString())
            pipeline.expire(tagTimeKey, IoRedisCacheHandler.defaultTtlSeconds())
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
