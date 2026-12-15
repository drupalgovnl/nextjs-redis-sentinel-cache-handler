/**
 * Factory for creating ioredis clients (Sentinel and direct).
 *
 * Encapsulates all Redis client construction, configuration parsing,
 * and event wiring so that consumers only deal with ready-to-use clients.
 */

import Redis from 'ioredis'
import type { RedisOptions } from 'ioredis'

import { DEFAULTS } from './constants'
import { Logger } from './logger'

interface SentinelNode {
  host: string
  port: number
}

interface SentinelConfig {
  sentinels: SentinelNode[]
  name: string
  password: string | undefined
  sentinelPassword: string | undefined
  db: number
  role: 'master' | 'slave'
  failoverDetector: boolean
  enableOfflineQueue: boolean
  enableAutoPipelining: boolean
  lazyConnect: boolean
  retryStrategy: (times: number) => number
}

export class RedisClientFactory {
  /**
   * Create a Sentinel-backed client for the given role.
   * Returns null when no REDIS_SENTINEL_URL is configured.
   */
  static createSentinelClient(role: 'master' | 'slave', label: string): Redis | null {
    const config = RedisClientFactory.buildSentinelConfig(role)

    if (!config) {
      return null
    }

    try {
      const client = new Redis({
        sentinels: config.sentinels,
        name: config.name,
        password: config.password,
        sentinelPassword: config.sentinelPassword,
        db: config.db,
        role: config.role,
        failoverDetector: config.failoverDetector,
        enableOfflineQueue: config.enableOfflineQueue,
        enableAutoPipelining: config.enableAutoPipelining,
        lazyConnect: config.lazyConnect,
        retryStrategy: config.retryStrategy,
        connectTimeout: 10000,
        commandTimeout: 5000,
        maxRetriesPerRequest: 3,
      } as RedisOptions)

      RedisClientFactory.attachEventHandlers(client, label)
      return client
    } catch (error) {
      Logger.getInstance().error(`[Redis] Failed to create ${label}:`, error)
      return null
    }
  }

  /**
   * Create a direct (non-Sentinel) Redis client.
   * Returns null when no REDIS_URL is configured.
   */
  static createDirectClient(label: string): Redis | null {
    const redisUrl = process.env.REDIS_URL

    if (!redisUrl) {
      return null
    }

    // ioredis lets values parsed from the URL win over explicit options, so a db
    // in the REDIS_URL path takes precedence and REDIS_DB applies to URLs that
    // do not name one.
    const db = RedisClientFactory.parseDbIndex(process.env.REDIS_DB)

    try {
      const client = new Redis(redisUrl, {
        password: process.env.REDIS_PASSWORD || undefined,
        db,
        connectTimeout: 10000,
        commandTimeout: 5000,
        maxRetriesPerRequest: 3,
        retryStrategy: RedisClientFactory.retryStrategy,
      })

      RedisClientFactory.attachEventHandlers(client, `${label} (direct)`)
      return client
    } catch (error) {
      Logger.getInstance().error(`[Redis] Failed to create direct ${label}:`, error)
      return null
    }
  }

  /**
   * Parse a database index from an environment value.
   * Returns undefined when unset or not a non-negative integer.
   */
  static parseDbIndex(value: string | undefined): number | undefined {
    if (value === undefined || value.trim() === '') {
      return undefined
    }

    const db = Number(value)

    if (!Number.isInteger(db) || db < 0) {
      Logger.getInstance().warn(`[Redis] Ignoring invalid REDIS_DB value: ${value}`)
      return undefined
    }

    return db
  }

  /** Parse comma-separated Sentinel URLs into an array of { host, port } nodes. */
  static parseSentinelUrls(sentinelUrl: string): SentinelNode[] {
    const logger = Logger.getInstance()

    return sentinelUrl
      .split(',')
      .map((u) => u.trim())
      .reduce<SentinelNode[]>((nodes, urlStr) => {
        try {
          const url = new URL(urlStr)
          nodes.push({
            host: url.hostname,
            port: parseInt(url.port) || DEFAULTS.SENTINEL_PORT,
          })
        } catch (error) {
          logger.error('[Redis] Failed to parse Sentinel URL:', error)
        }
        return nodes
      }, [])
  }

  /**
   * Build an ioredis Sentinel configuration object.
   * Returns null when REDIS_SENTINEL_URL is not set or no valid URLs are found.
   */
  static buildSentinelConfig(role: 'master' | 'slave'): SentinelConfig | null {
    const sentinelUrl = process.env.REDIS_SENTINEL_URL

    if (!sentinelUrl) {
      return null
    }

    const sentinels = RedisClientFactory.parseSentinelUrls(sentinelUrl)

    if (sentinels.length === 0) {
      Logger.getInstance().error('[Redis] No valid Sentinel URLs found')
      return null
    }

    const password = process.env.REDIS_PASSWORD

    return {
      sentinels,
      name: process.env.REDIS_SENTINEL_MASTER_NAME || DEFAULTS.MASTER_NAME,
      password,
      sentinelPassword: password,
      db: RedisClientFactory.parseDbIndex(process.env.REDIS_DB) ?? DEFAULTS.DB,
      role,
      failoverDetector: true,
      enableOfflineQueue: true,
      enableAutoPipelining: process.env.REDIS_ENABLE_AUTOPIPELINING == '1' || DEFAULTS.ENABLE_AUTOPIPELINING,
      lazyConnect: false,
      retryStrategy: RedisClientFactory.retryStrategy,
    }
  }

  /**
   * Reconnect backoff shared by all clients: linear, capped at MAX_RETRY_DELAY_MS.
   *
   * Never returns null. Returning null makes ioredis give up and move the client
   * to the permanent "end" state, so a short outage (or a Sentinel failover that
   * takes longer than a few hundred ms) would disable Redis until restart.
   * Callers stay fast during outages because the cache handler only uses
   * clients in the "ready" state and falls back to the filesystem otherwise.
   */
  static retryStrategy(times: number): number {
    const delay = Math.min(times * 100, DEFAULTS.MAX_RETRY_DELAY_MS)
    Logger.getInstance().log(`[Redis] Retrying connection in ${delay}ms (attempt ${times})`)
    return delay
  }

  /**
   * Attach common event handlers to a Redis client.
   * Only logs state transitions (not every event) to keep output clean.
   */
  private static attachEventHandlers(client: Redis, label: string): void {
    const logger = Logger.getInstance()
    let isReady = false

    client.on('ready', () => {
      if (!isReady) {
        logger.log(`[Redis] ${label} ready`)
        isReady = true
      }
    })

    client.on('error', (error: Error & { code?: string }) => {
      // Only log critical errors, not connection retry noise.
      if (error.code !== 'ECONNREFUSED' && error.code !== 'ETIMEDOUT') {
        logger.error(`[Redis] ${label} error:`, error.message)
      }
    })

    client.on('+switch-master', (newMaster: unknown) => {
      logger.log(`[Redis] ${label} failover to:`, newMaster)
    })
  }
}
