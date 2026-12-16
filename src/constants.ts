/** Default configuration values. */
export const DEFAULTS = {
  SENTINEL_PORT: 26379,
  REDIS_PORT: 6379,
  MASTER_NAME: 'myprimary',
  DB: 0,
  KEY_PREFIX: 'cache:',
  ERROR_THRESHOLD: 5,
  COOLDOWN_MS: 30000,
  /**
   * @deprecated No longer used: clients now retry indefinitely with backoff
   * capped at MAX_RETRY_DELAY_MS. Kept so existing imports keep compiling.
   */
  MAX_RETRIES: 3,
  MAX_RETRY_DELAY_MS: 3000,
  CLIENT_RECREATE_DELAY_MS: 5000,
  MASTER_READY_WAIT_MS: 2000,
  INVALIDATION_RETRY_DELAY_MS: 5000,
  DEFAULT_TTL_SECONDS: 86400 * 14,
  TAG_SET_TTL_MULTIPLIER: 2,
  CLIENT_READY_TIMEOUT_MS: 10000,
  ENABLE_AUTOPIPELINING: false,
  FS_FALLBACK_ON_MISS: true,
  /** Written by `next build` at the root of the dist dir. */
  BUILD_ID_FILE: 'BUILD_ID',
} as const

/** Redis key namespace prefixes. */
export const KEY_PREFIXES = {
  TAGS: 'tags:',
  TAG_TIME: 'tagtime:',
  /**
   * Marks the build-scoped segment of a key: `<envPrefix>b:<buildId>:<cacheKey>`.
   *
   * Every `next build` produces a new BUILD_ID, and prerendered HTML hardcodes
   * `/_next/static/<BUILD_ID>/...` script tags. Without this segment a new
   * deployment reads HTML written by the previous one and serves script tags
   * pointing at a static directory that no longer exists on disk.
   */
  BUILD: 'b:',
} as const
