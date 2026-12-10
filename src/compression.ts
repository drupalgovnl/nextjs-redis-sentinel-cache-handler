/**
 * Gzip compression for serialized cache entries.
 *
 * Stored formats:
 *   Compressed    → "gzip:" + base64(gzip(<json>))
 *   Uncompressed  → <json> (also the format written by 0.1.x)
 *
 * Configuration (environment variables, re-read on every write):
 *   REDIS_CACHE_GZIP            - "false"/"0"/"off"/"no" disables compression (default: enabled).
 *   REDIS_CACHE_GZIP_THRESHOLD  - minimum JSON size in bytes to compress (default: 1000; 0 = always).
 *
 * Invalid values log a single warning and fall back to the default.
 * Compressed entries can always be read, even when compression is disabled.
 */

import { gunzipSync, gzipSync } from 'node:zlib'

import { DEFAULTS } from './constants'
import { Logger } from './logger'

export const GZIP_PREFIX = 'gzip:'

const ENABLED_VALUES = new Set(['', 'true', '1', 'on', 'yes'])
const DISABLED_VALUES = new Set(['false', '0', 'off', 'no'])

export type CompressionOutcome = 'disabled' | 'below threshold' | 'not smaller' | 'compressed'

export interface CompressionResult {
  /** Value to store: the gzip-prefixed payload or the original JSON. */
  value: string
  outcome: CompressionOutcome
  jsonBytes: number
  storedBytes: number
  threshold: number
  compressedBytes?: number
}

let enabledCache: { raw: string | undefined; enabled: boolean } | null = null
let thresholdCache: { raw: string | undefined; threshold: number } | null = null

/** Parse REDIS_CACHE_GZIP; parsed once per distinct value so invalid values warn only once. */
function isGzipEnabled(): boolean {
  const raw = process.env.REDIS_CACHE_GZIP

  if (!enabledCache || enabledCache.raw !== raw) {
    const normalized = raw?.trim().toLowerCase()
    let enabled: boolean = DEFAULTS.GZIP_ENABLED

    if (normalized !== undefined && DISABLED_VALUES.has(normalized)) {
      enabled = false
    } else if (normalized !== undefined && !ENABLED_VALUES.has(normalized)) {
      Logger.getInstance().warn('[Compression] Invalid REDIS_CACHE_GZIP value, gzip stays enabled:', raw)
    }

    enabledCache = { raw, enabled }
  }

  return enabledCache.enabled
}

/** Parse REDIS_CACHE_GZIP_THRESHOLD; parsed once per distinct value so invalid values warn only once. */
function getGzipThreshold(): number {
  const raw = process.env.REDIS_CACHE_GZIP_THRESHOLD

  if (!thresholdCache || thresholdCache.raw !== raw) {
    const trimmed = raw?.trim() ?? ''
    const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN
    let threshold: number = DEFAULTS.GZIP_THRESHOLD_BYTES

    if (Number.isSafeInteger(parsed)) {
      threshold = parsed
    } else if (trimmed !== '') {
      Logger.getInstance().warn(
        `[Compression] Invalid REDIS_CACHE_GZIP_THRESHOLD value, using ${DEFAULTS.GZIP_THRESHOLD_BYTES} bytes:`,
        raw,
      )
    }

    thresholdCache = { raw, threshold }
  }

  return thresholdCache.threshold
}

/**
 * Gzip a serialized entry when compression is enabled, the JSON is at least
 * `threshold` bytes, and the encoded result is smaller than the JSON itself.
 */
export function compressCacheValue(json: string): CompressionResult {
  const jsonBytes = Buffer.byteLength(json)
  const threshold = getGzipThreshold()
  const uncompressed = { value: json, jsonBytes, storedBytes: jsonBytes, threshold }

  if (!isGzipEnabled()) {
    return { ...uncompressed, outcome: 'disabled' }
  }

  if (jsonBytes < threshold) {
    return { ...uncompressed, outcome: 'below threshold' }
  }

  const compressed = gzipSync(json)
  const value = GZIP_PREFIX + compressed.toString('base64')
  const compressedBytes = compressed.byteLength

  // Prefix and base64 are ASCII, so string length equals the stored byte size.
  if (value.length >= jsonBytes) {
    return { ...uncompressed, outcome: 'not smaller', compressedBytes }
  }

  return { value, outcome: 'compressed', jsonBytes, storedBytes: value.length, threshold, compressedBytes }
}

/** Return true if the stored value uses the gzip format. */
export function isCompressedCacheValue(data: string): boolean {
  return data.startsWith(GZIP_PREFIX)
}

/** Decode a "gzip:" value back to its JSON string. Throws on corrupt data. */
export function decompressCacheValue(data: string): { json: string; compressedBytes: number } {
  const compressed = Buffer.from(data.slice(GZIP_PREFIX.length), 'base64')
  return { json: gunzipSync(compressed).toString('utf8'), compressedBytes: compressed.byteLength }
}
