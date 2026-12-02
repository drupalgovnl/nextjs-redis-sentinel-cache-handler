/**
 * Singleton Redis client manager.
 *
 * Shares a single master and replica connection across all cache handler
 * instances. Initialization is non-blocking (fire-and-forget via setImmediate)
 * so that handlers never wait for Redis to become ready.
 *
 * Clients that end (closed with no further reconnect attempts) are replaced
 * after CLIENT_RECREATE_DELAY_MS, so a dead connection never disables Redis
 * for the rest of the process lifetime.
 *
 * Uses globalThis to survive hot-reload in development (same pattern as
 * Prisma/Next.js recommendations for singleton database clients).
 */

import type Redis from 'ioredis'

import { RedisClientFactory } from './client-factory'
import { DEFAULTS } from './constants'
import { Logger } from './logger'

type ClientRole = 'master' | 'replica'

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
  private closed = false
  private readonly recreateTimers = new Map<ClientRole, NodeJS.Timeout>()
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
      // disconnect() may have run before this callback fired.
      if (this.closed) {
        return
      }

      if (process.env.REDIS_SENTINEL_URL) {
        logger.log('[Redis] Using Sentinel configuration')
        this.masterClient = this.createClient('master')
        this.replicaClient = this.createClient('replica')
      } else if (process.env.REDIS_URL) {
        logger.log('[Redis] Using direct connection')
        this.masterClient = this.createClient('master')
      } else {
        logger.log('[Redis] No Redis configuration found (REDIS_SENTINEL_URL or REDIS_URL not set)')
      }
    })
  }

  /**
   * Create the client for a role and watch it for a permanent close.
   * Returns null when Redis is not configured or the client could not be built.
   */
  private createClient(role: ClientRole): Redis | null {
    const client = process.env.REDIS_SENTINEL_URL
      ? RedisClientFactory.createSentinelClient(role === 'master' ? 'master' : 'slave', role)
      : RedisClientFactory.createDirectClient(role)

    if (client) {
      client.once('end', () => this.handleClientEnd(role, client))
    }

    return client
  }

  /**
   * Schedule a replacement for a client that ended.
   * Ignored after disconnect() and for clients that were already replaced.
   */
  private handleClientEnd(role: ClientRole, client: Redis): void {
    if (this.closed || this.getClient(role) !== client || this.recreateTimers.has(role)) {
      return
    }

    const delay = DEFAULTS.CLIENT_RECREATE_DELAY_MS
    Logger.getInstance().warn(`[Redis] ${role} connection ended, recreating in ${delay}ms`)

    const timer = setTimeout(() => {
      this.recreateTimers.delete(role)
      if (this.closed) {
        return
      }
      this.setClient(role, this.createClient(role))
    }, delay)

    // Don't keep the process alive just to reconnect.
    timer.unref()
    this.recreateTimers.set(role, timer)
  }

  private getClient(role: ClientRole): Redis | null {
    return role === 'master' ? this.masterClient : this.replicaClient
  }

  private setClient(role: ClientRole, client: Redis | null): void {
    if (role === 'master') {
      this.masterClient = client
    } else {
      this.replicaClient = client
    }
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
    // Set before quitting so the resulting "end" events don't trigger a recreate.
    this.closed = true
    for (const timer of this.recreateTimers.values()) {
      clearTimeout(timer)
    }
    this.recreateTimers.clear()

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
    if (globalThis[GLOBAL_KEY] === this) {
      delete globalThis[GLOBAL_KEY]
    }
  }
}
