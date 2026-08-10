/**
 * @rijksoverheid/nextjs-ioredis-cache-handler
 *
 * Production-grade Next.js cache handler backed by ioredis with Redis Sentinel support.
 *
 * Configuration (environment variables):
 *
 *   Sentinel mode:
 *     REDIS_SENTINEL_URL          - e.g. redis://localhost:26379 (comma-separated for multiple).
 *     REDIS_SENTINEL_MASTER_NAME  - default: "myprimary".
 *     REDIS_PASSWORD              - shared password for Sentinel and Redis.
 *
 *   Direct mode:
 *     REDIS_URL                   - e.g. redis://host:6379.
 *     REDIS_PASSWORD              - optional.
 *
 *   General:
 *     REDIS_CACHE_PREFIX          - key namespace (default: "cache:").
 *     REDIS_CACHE_DEBUG_LEVEL     - 0=silent, 1=errors, 2=+warnings, 3=+debug.
 *     REDIS_ENABLE_AUTOPIPELINING - 1=enabled (default: disabled)
 *
 *   In-memory LRU tier (serves hot entries without a Redis read or JSON.parse):
 *     REDIS_CACHE_LRU_ENABLED     - 0=disabled (default: enabled).
 *     REDIS_CACHE_LRU_MAX         - max entries held in memory (default: 1000).
 *     REDIS_CACHE_LRU_MAX_SIZE    - approx memory budget in bytes (default: 50MB).
 *     REDIS_CACHE_LRU_TTL_MS      - in-memory entry TTL in ms (default: 5000).
 *
 * Usage:
 *   // next.config.js
 *   module.exports = {
 *     cacheHandler: require.resolve('@rijksoverheid/nextjs-ioredis-cache-handler'),
 *     cacheMaxMemorySize: 0,
 *   }
 */

export { IoRedisCacheHandler } from './cache-handler'
export { RedisClientManager } from './client-manager'
export { RedisClientFactory } from './client-factory'
export { LruCacheManager } from './lru-manager'
export type { CacheEntry } from './lru-manager'
export { CacheSerializer } from './serializer'
export { Logger, LogLevel } from './logger'
export { DEFAULTS, KEY_PREFIXES } from './constants'

// Default export for Next.js cacheHandler (expects the handler class directly).
export { IoRedisCacheHandler as default } from './cache-handler'
