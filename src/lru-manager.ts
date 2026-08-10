/**
 * In-memory LRU tier that sits in front of Redis.
 *
 * Setting a custom `cacheHandler` disables Next.js's built-in in-memory ISR
 * cache, so without this tier every request pays a Redis round-trip plus a
 * full JSON deserialization of the page payload — even for hot pages. This
 * manager restores a process-local fast path: entries are stored already
 * deserialized, so a memory hit skips both the Redis read and the JSON.parse.
 *
 * Bounded by entry count and an approximate byte budget, with a short TTL so a
 * revalidateTag on another instance cannot keep a stale copy alive for long.
 *
 * Uses globalThis to survive hot-reload in development and to share one cache
 * across all handler instances in a process (same pattern as RedisClientManager).
 */

import { LRUCache } from 'lru-cache'

import { DEFAULTS } from './constants'
import { Logger } from './logger'

export interface CacheEntry {
  lastModified: number
  value: unknown
  tags: string[]
}

const GLOBAL_KEY = '__redisLruCacheManager' as const

declare global {
  // eslint-disable-next-line no-var
  var __redisLruCacheManager: LruCacheManager | undefined
}

/** Parse a boolean env var, defaulting to `fallback` when unset. */
function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback
  }
  return value !== '0' && value.toLowerCase() !== 'false'
}

/** Parse a positive-integer env var, defaulting to `fallback` when unset/invalid. */
function parseIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback
  }
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export class LruCacheManager {
  private readonly cache: LRUCache<string, CacheEntry> | null

  /** Get or create the shared manager instance. */
  static getInstance(): LruCacheManager {
    if (!globalThis[GLOBAL_KEY]) {
      globalThis[GLOBAL_KEY] = new LruCacheManager()
    }
    return globalThis[GLOBAL_KEY]
  }

  /** Private — construct via getInstance() so the process shares one cache. */
  private constructor() {
    const enabled = parseBoolEnv(process.env.REDIS_CACHE_LRU_ENABLED, DEFAULTS.LRU_ENABLED)

    if (!enabled) {
      this.cache = null
      Logger.getInstance().log('[Cache] In-memory LRU tier disabled')
      return
    }

    const max = parseIntEnv(process.env.REDIS_CACHE_LRU_MAX, DEFAULTS.LRU_MAX_ENTRIES)
    const maxSize = parseIntEnv(process.env.REDIS_CACHE_LRU_MAX_SIZE, DEFAULTS.LRU_MAX_BYTES)
    const ttl = parseIntEnv(process.env.REDIS_CACHE_LRU_TTL_MS, DEFAULTS.LRU_TTL_MS)

    this.cache = new LRUCache<string, CacheEntry>({
      max,
      maxSize,
      ttl,
      // Absolute staleness bound — do not extend an entry's life on read.
      updateAgeOnGet: false,
      // Every set() passes an explicit `size`; this is only a safety fallback.
      sizeCalculation: () => 1,
    })

    Logger.getInstance().log(`[Cache] In-memory LRU tier enabled (max=${max}, maxSize=${maxSize}B, ttl=${ttl}ms)`)
  }

  /** Look up a deserialized entry by its full Redis key. Returns null on miss. */
  get(key: string): CacheEntry | null {
    return this.cache?.get(key) ?? null
  }

  /**
   * Store a deserialized entry.
   *
   * The wrapper and its `tags` array are frozen — both are always constructed by
   * this package, and the handler's tag-freshness check depends on them. `value`
   * is deliberately left mutable: a shallow freeze would not cover nested payload
   * fields anyway, deep-freezing every payload is the per-request cost this tier
   * exists to avoid, and on the write path `value` aliases the object Next.js
   * passed to set() and still owns. Callers must treat a get() result as read-only.
   *
   * @param sizeBytes serialized byte length, used for the memory budget.
   */
  set(key: string, entry: CacheEntry, sizeBytes: number): void {
    // Return before freezing so a disabled tier leaves the caller's entry untouched.
    if (!this.cache) {
      return
    }

    Object.freeze(entry.tags)
    Object.freeze(entry)
    // `size` must be a positive integer for maxSize accounting.
    this.cache.set(key, entry, { size: Math.max(1, sizeBytes) })
  }

  /** Evict a single entry (e.g. on delete or invalidation). */
  delete(key: string): void {
    this.cache?.delete(key)
  }

  /** Drop every entry carrying at least one of the given tags. */
  evictByTags(tags: string[]): void {
    if (!this.cache || tags.length === 0) {
      return
    }

    const tagSet = new Set(tags)
    const toDelete: string[] = []

    for (const [key, entry] of this.cache.entries()) {
      if (entry.tags.some((tag) => tagSet.has(tag))) {
        toDelete.push(key)
      }
    }

    for (const key of toDelete) {
      this.cache.delete(key)
    }
  }

  /** Clear the entire in-memory cache. */
  clear(): void {
    this.cache?.clear()
  }
}
