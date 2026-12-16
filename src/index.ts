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
 *     REDIS_DB                    - database index (default: 0). A db in REDIS_URL wins over it.
 *     REDIS_CACHE_PREFIX          - key namespace (default: "cache:").
 *     REDIS_CACHE_DEBUG_LEVEL     - 0=silent, 1=errors, 2=+warnings, 3=+debug.
 *     REDIS_ENABLE_AUTOPIPELINING - 0=disabled, 1=enabled
 *     REDIS_CACHE_BUILD_ID        - override the build ID used to scope keys (default: .next/BUILD_ID).
 *     REDIS_CACHE_FS_FALLBACK_ON_MISS - 0=disabled (default: enabled).
 *     REDIS_CACHE_TTL_SECONDS     - baseline entry TTL (default: 14 days).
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
export { CacheSerializer } from './serializer'
export { Logger, LogLevel } from './logger'
export { DEFAULTS, KEY_PREFIXES } from './constants'

// Default export for Next.js cacheHandler (expects the handler class directly).
export { IoRedisCacheHandler as default } from './cache-handler'
