/**
 * Singleton Redis client manager.
 *
 * Shares a single master and replica connection across all cache handler
 * instances. Initialization is non-blocking (fire-and-forget via setImmediate)
 * so that handlers never wait for Redis to become ready.
 *
 * Uses globalThis to survive hot-reload in development (same pattern as
 * Prisma/Next.js recommendations for singleton database clients).
 */

import type Redis from 'ioredis'

import { RedisClientFactory } from './client-factory'
import { Logger } from './logger'

export interface CacheState {
  redisAvailable: boolean
  lastErrorTime: number
  errorCount: number
}

const GLOBAL_KEY = '__redisClientManager' as const

declare global {
  // eslint-disable-next-line no-var
  var __redisClientManager: RedisClientManager | undefined
}

export class RedisClientManager {
  private masterClient: Redis | null = null
  private replicaClient: Redis | null = null
  private initializationStarted = false
  private readonly cacheState: CacheState = {
    redisAvailable: true,
    lastErrorTime: 0,
    errorCount: 0,
  }

  /** Get or create the shared manager instance. */
  static getInstance(): RedisClientManager {
    if (!globalThis[GLOBAL_KEY]) {
      globalThis[GLOBAL_KEY] = new RedisClientManager()
    }
    return globalThis[GLOBAL_KEY]
  }

  constructor() {
    // Guard against direct construction when singleton already exists.
    if (globalThis[GLOBAL_KEY]) {
      return globalThis[GLOBAL_KEY]
    }

    Logger.getInstance().log('[Redis] Initializing client manager')
    this.startInitialization()
  }

  /**
   * Kick off Redis client creation in the background.
   * Safe to call multiple times — only runs once.
   */
  private startInitialization(): void {
    if (this.initializationStarted) {
      return
    }

    this.initializationStarted = true
    const logger = Logger.getInstance()

    setImmediate(() => {
      if (process.env.REDIS_SENTINEL_URL) {
        logger.log('[Redis] Using Sentinel configuration')
        this.masterClient = RedisClientFactory.createSentinelClient('master', 'master')
        this.replicaClient = RedisClientFactory.createSentinelClient('slave', 'replica')
      } else if (process.env.REDIS_URL) {
        logger.log('[Redis] Using direct connection')
        this.masterClient = RedisClientFactory.createDirectClient('master')
      } else {
        logger.log('[Redis] No Redis configuration found (REDIS_SENTINEL_URL or REDIS_URL not set)')
      }
    })
  }

  getMasterClient(): Redis | null {
    return this.masterClient
  }

  getReplicaClient(): Redis | null {
    return this.replicaClient
  }

  getCacheState(): CacheState {
    return this.cacheState
  }

  /** Connection stats for monitoring / health checks. */
  getStats(): { masterStatus: string; replicaStatus: string } {
    return {
      masterStatus: this.masterClient ? this.masterClient.status : 'null',
      replicaStatus: this.replicaClient ? this.replicaClient.status : 'null',
    }
  }

  /** Gracefully close all Redis connections and reset the singleton. */
  async disconnect(): Promise<void> {
    const promises: Promise<string>[] = []

    if (this.masterClient) {
      promises.push(this.masterClient.quit())
    }
    if (this.replicaClient) {
      promises.push(this.replicaClient.quit())
    }

    await Promise.allSettled(promises)

    this.masterClient = null
    this.replicaClient = null
    this.initializationStarted = false
    delete globalThis[GLOBAL_KEY]
  }
}
