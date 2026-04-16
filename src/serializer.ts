/**
 * Cache entry serializer with support for Buffer and Map types.
 *
 * Custom wire format:
 *   Buffer  → { $buffer: "<base64>" }
 *   Map     → { $map: { key: value, ... } }
 *
 * Circular references are detected and throw a TypeError.
 */

import { Logger } from './logger'

export class CacheSerializer {
  /**
   * Serialize a cache entry to a JSON string.
   * Returns the JSON string or null on failure.
   */
  static serialize(entry: unknown): string | null {
    try {
      return JSON.stringify(CacheSerializer.normalize(entry))
    } catch (error) {
      Logger.getInstance().error('[Serializer] Serialization failed:', error)
      return null
    }
  }

  /**
   * Deserialize a JSON string back to a cache entry.
   * Restores Buffer and Map types from their wire format.
   * Returns the parsed object or null on failure.
   */
  static deserialize(data: string): unknown {
    try {
      return JSON.parse(data, (_key: string, value: unknown) => {
        if (value && typeof value === 'object') {
          const obj = value as Record<string, unknown>

          // Wire format: { $buffer: "<base64>" }.
          if ('$buffer' in obj && typeof obj.$buffer === 'string') {
            return Buffer.from(obj.$buffer, 'base64')
          }

          // Legacy Node.js Buffer serialization: { type: "Buffer", data: [...] }.
          if (obj.type === 'Buffer' && Array.isArray(obj.data)) {
            return Buffer.from(obj.data as number[])
          }

          // Wire format: { $map: { ... } }.
          if ('$map' in obj && typeof obj.$map === 'object' && obj.$map !== null) {
            return new Map(Object.entries(obj.$map as Record<string, unknown>))
          }
        }
        return value
      })
    } catch (error) {
      Logger.getInstance().error('[Serializer] Deserialization failed:', error)
      return null
    }
  }

  /**
   * Recursively normalize a value for JSON serialization.
   * Converts Buffers and Maps to their wire format.
   */
  static normalize(value: unknown, seen = new WeakSet()): unknown {
    if (Buffer.isBuffer(value)) {
      return { $buffer: (value as Buffer).toString('base64') }
    }

    if (value instanceof Map) {
      CacheSerializer.guardCircular(value, seen)
      const result: Record<string, unknown> = {}
      for (const [key, entry] of value.entries()) {
        result[key as string] = CacheSerializer.normalize(entry, seen)
      }
      seen.delete(value)
      return { $map: result }
    }

    if (Array.isArray(value)) {
      CacheSerializer.guardCircular(value, seen)
      const result = value.map((item) => CacheSerializer.normalize(item, seen))
      seen.delete(value)
      return result
    }

    if (CacheSerializer.isPlainObject(value)) {
      CacheSerializer.guardCircular(value, seen)
      const result: Record<string, unknown> = {}
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        result[key] = CacheSerializer.normalize(entry, seen)
      }
      seen.delete(value)
      return result
    }

    return value
  }

  /** Check if a value is a plain object (not a class instance). */
  static isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') {
      return false
    }
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
  }

  /** Throw if the value was already visited (circular reference). */
  private static guardCircular(value: object, seen: WeakSet<object>): void {
    if (seen.has(value)) {
      throw new TypeError('Cannot serialize circular structures')
    }
    seen.add(value)
  }
}
