import type Redis from 'ioredis'
import { ReadableStream } from 'node:stream/web'

import { DEFAULTS, REDIS_CACHE_PREFIX } from '../constants'
import { RedisClientManager } from '../client-manager'
import { Logger } from '../logger'

interface RemoteCacheEntry {
  value: ReadableStream<Uint8Array>
  tags?: string[]
  stale?: number
  timestamp?: number
  expire?: number
  revalidate?: number
}

interface StoredRemoteCacheEntry {
  value: string
  tags?: string[]
  stale?: number
  timestamp?: number
  expire?: number
  revalidate?: number
}

const tagTimestamps = new Map<string, number>()

function getKeyPrefix(): string {
  return process.env[REDIS_CACHE_PREFIX] || DEFAULTS.KEY_PREFIX
}

function getDataKey(cacheKey: string): string {
  return `${getKeyPrefix()}remote:data:${cacheKey}`
}

function getTagTimestampsKey(): string {
  return `${getKeyPrefix()}remote:tag-timestamps`
}

function getClientManager(): RedisClientManager {
  return RedisClientManager.getInstance()
}

function getReadClient(): Redis | null {
  const manager = getClientManager()
  const replica = manager.getReplicaClient()

  if (replica && replica.status === 'ready') {
    return replica
  }

  const master = manager.getMasterClient()

  if (master && master.status === 'ready') {
    return master
  }

  return null
}

function getWriteClient(): Redis | null {
  const master = getClientManager().getMasterClient()

  if (master && master.status === 'ready') {
    return master
  }

  return null
}

function getTags(tags: string[] | undefined, softTags: string[] | undefined): string[] {
  return [...new Set([...(tags || []), ...(softTags || [])])]
}

function isStale(entry: Pick<RemoteCacheEntry, 'tags' | 'timestamp'>, softTags?: string[]): boolean {
  const timestamp = typeof entry.timestamp === 'number' ? entry.timestamp : 0

  for (const tag of getTags(entry.tags, softTags)) {
    const invalidatedAt = tagTimestamps.get(tag) || 0

    if (invalidatedAt > timestamp) {
      return true
    }
  }

  return false
}

async function streamToBase64(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader()
  const chunks: Buffer[] = []

  try {
    while (true) {
      const { done, value } = await reader.read()

      if (done) {
        break
      }

      if (value !== undefined) {
        chunks.push(Buffer.from(value))
      }
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks).toString('base64')
}

function base64ToStream(value: string): ReadableStream<Uint8Array> {
  const buffer = Buffer.from(value, 'base64')

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(buffer)
      controller.close()
    },
  })
}

function serializeEntry(entry: RemoteCacheEntry, value: string): string {
  const stored: StoredRemoteCacheEntry = {
    value,
    tags: entry.tags,
    stale: entry.stale,
    timestamp: entry.timestamp,
    expire: entry.expire,
    revalidate: entry.revalidate,
  }

  return JSON.stringify(stored)
}

function deserializeEntry(serialized: string): RemoteCacheEntry | undefined {
  const stored = JSON.parse(serialized) as StoredRemoteCacheEntry

  if (!stored || typeof stored.value !== 'string') {
    return undefined
  }

  return {
    value: base64ToStream(stored.value),
    tags: stored.tags,
    stale: stored.stale,
    timestamp: stored.timestamp,
    expire: stored.expire,
    revalidate: stored.revalidate,
  }
}

function logError(operation: string, error: unknown): void {
  Logger.getInstance().error(`[RemoteCache] ${operation} failed:`, error)
}

const remoteCacheHandler = {
  async get(cacheKey: string, softTags?: string[]): Promise<RemoteCacheEntry | undefined> {
    try {
      const client = getReadClient()

      if (!client) {
        return undefined
      }

      const serialized = await client.get(getDataKey(cacheKey))

      if (!serialized) {
        return undefined
      }

      const entry = deserializeEntry(serialized)

      if (!entry || isStale(entry, softTags)) {
        return undefined
      }

      return entry
    } catch (error) {
      logError('get()', error)
      return undefined
    }
  },

  async set(cacheKey: string, pendingEntry: Promise<RemoteCacheEntry> | RemoteCacheEntry): Promise<void> {
    try {
      const entry = await pendingEntry
      const client = getWriteClient()

      if (!client) {
        return
      }

      const serialized = serializeEntry(entry, await streamToBase64(entry.value))
      const ttl = entry.expire

      if (typeof ttl === 'number' && Number.isFinite(ttl) && ttl > 0) {
        await client.set(getDataKey(cacheKey), serialized, 'EX', Math.ceil(ttl))
        return
      }

      await client.set(getDataKey(cacheKey), serialized)
    } catch (error) {
      logError('set()', error)
    }
  },

  async refreshTags(): Promise<void> {
    try {
      const client = getReadClient()

      if (!client) {
        return
      }

      const timestamps = await client.hgetall(getTagTimestampsKey())

      for (const [tag, timestamp] of Object.entries(timestamps)) {
        const value = Number(timestamp)

        if (Number.isFinite(value)) {
          tagTimestamps.set(tag, value)
        }
      }
    } catch (error) {
      logError('refreshTags()', error)
    }
  },

  getExpiration(tags: string[]): number {
    let expiration = 0

    for (const tag of tags) {
      expiration = Math.max(expiration, tagTimestamps.get(tag) || 0)
    }

    return expiration
  },

  async updateTags(tags: string[]): Promise<void> {
    try {
      if (tags.length === 0) {
        return
      }

      const timestamp = Date.now()
      const values: Record<string, string> = {}

      for (const tag of tags) {
        tagTimestamps.set(tag, timestamp)
        values[tag] = timestamp.toString()
      }

      const client = getWriteClient()

      if (!client) {
        return
      }

      await client.hset(getTagTimestampsKey(), values)
    } catch (error) {
      logError('updateTags()', error)
    }
  },
}

export default remoteCacheHandler
