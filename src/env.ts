/** Environment variable parsing helpers. */

/** Parse a boolean env var, defaulting to `fallback` when unset. */
export function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback
  }
  return value !== '0' && value.toLowerCase() !== 'false'
}

/** Parse a positive-integer env var, defaulting to `fallback` when unset/invalid. */
export function parseIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback
  }
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}
