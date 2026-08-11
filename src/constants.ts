/** Default configuration values. */
export const DEFAULTS = {
  SENTINEL_PORT: 26379,
  REDIS_PORT: 6379,
  MASTER_NAME: 'myprimary',
  DB: 0,
  KEY_PREFIX: 'cache:',
  ERROR_THRESHOLD: 5,
  COOLDOWN_MS: 30000,
  MAX_RETRIES: 3,
  MAX_RETRY_DELAY_MS: 3000,
  DEFAULT_TTL_SECONDS: 86400 * 14,
  TAG_SET_TTL_MULTIPLIER: 2,
  CLIENT_READY_TIMEOUT_MS: 10000,
  ENABLE_AUTOPIPELINING: false,
  FS_FALLBACK_ON_MISS: true,
  BUILD_ID_FILE: 'BUILD_ID',
} as const

/** Redis key namespace prefixes. */
export const KEY_PREFIXES = {
  TAGS: 'tags:',
  TAG_TIME: 'tagtime:',
  BUILD: 'b:',
} as const
