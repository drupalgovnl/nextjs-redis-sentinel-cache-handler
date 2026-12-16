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
 * Tag revalidations that could not reach the master are queued here and
 * replayed as soon as the master is ready again. Otherwise replicas would keep
 * serving the invalidated entries until their TTL expires.
 *
 * Uses globalThis to survive hot-reload in development (same pattern as
 * Prisma/Next.js recommendations for singleton database clients).
 */

import type Redis from 'ioredis'

import { RedisClientFactory } from './client-factory'
import { DEFAULTS } from './constants'
import { Logger } from './logger'
import { invalidateTags } from './tag-invalidation'
import type { TagKeyspace } from './tag-invalidation'

type ClientRole = 'master' | 'replica'

/** Revalidations queued for one keyspace: tag → revalidation timestamp. */
interface PendingInvalidation {
  keyspace: TagKeyspace
  tagTimes: Map<string, number>
}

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
  /** Queued revalidations, keyed by the keyspace's keyPrefix. */
  private pendingInvalidations = new Map<string, PendingInvalidation>()
  private readonly masterReadyWaiters = new Set<() => void>()
  private replayTimer: NodeJS.Timeout | null = null
  private replaying = false
  /** Set when a wait for the master timed out; cleared when it is ready again. */
  private masterWaitTimedOut = false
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
      if (role === 'master') {
        client.on('ready', () => this.handleMasterReady(client))
      }
    }

    return client
  }

  /** Wake up revalidations waiting for the master and replay queued ones. */
  private handleMasterReady(client: Redis): void {
    if (this.closed || this.masterClient !== client) {
      return
    }

    this.masterWaitTimedOut = false
    for (const wake of [...this.masterReadyWaiters]) {
      wake()
    }
    void this.replayPendingInvalidations()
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

  /** Whether Redis is configured and this manager has not been disconnected. */
  isConfigured(): boolean {
    return !this.closed && Boolean(process.env.REDIS_SENTINEL_URL || process.env.REDIS_URL)
  }

  /**
   * Whether a wait for the master timed out and the master has not been ready
   * since. Lets callers skip waiting again during a long outage.
   */
  hasMasterWaitTimedOut(): boolean {
    return this.masterWaitTimedOut
  }

  /**
   * Resolve with the master once it is ready, or null after timeoutMs.
   * Also covers a master that is replaced while waiting.
   */
  waitForMasterReady(timeoutMs: number): Promise<Redis | null> {
    const ready = this.getReadyMaster()

    if (ready || this.closed || timeoutMs <= 0) {
      return Promise.resolve(ready)
    }

    return new Promise((resolve) => {
      const wake = (): void => {
        clearTimeout(timer)
        this.masterReadyWaiters.delete(wake)
        resolve(this.getReadyMaster())
      }
      const timer = setTimeout(() => {
        if (!this.getReadyMaster()) {
          this.masterWaitTimedOut = true
        }
        wake()
      }, timeoutMs)
      this.masterReadyWaiters.add(wake)
    })
  }

  /**
   * Queue a tag revalidation that could not be applied to the master.
   * It is replayed as soon as the master is ready; the newest timestamp per
   * tag wins, so memory is bounded by the number of distinct tags.
   *
   * @param keyspace - Prefixes and TTL of the handler's tag data.
   * @param tagTimes - Tag → revalidation timestamp (ms since epoch).
   */
  queueInvalidation(keyspace: TagKeyspace, tagTimes: ReadonlyMap<string, number>): void {
    if (this.closed) {
      return
    }

    // Error level so it shows at the lowest log level: until the master is
    // back, replicas keep serving pages these revalidations should retire.
    if (this.pendingInvalidations.size === 0) {
      Logger.getInstance().error(
        `[Redis] Could not apply tag revalidations to the master (status: ${this.masterClient?.status ?? 'null'}), queueing them until it is ready`,
      )
    }

    this.mergePending(keyspace, tagTimes)

    // The master may be ready while the revalidation itself failed: no
    // "ready" event will follow, so retry on a timer instead.
    if (this.getReadyMaster()) {
      this.scheduleReplay()
    }
  }

  private getReadyMaster(): Redis | null {
    if (this.closed || this.masterClient?.status !== 'ready') {
      return null
    }
    return this.masterClient
  }

  private mergePending(keyspace: TagKeyspace, tagTimes: ReadonlyMap<string, number>): void {
    let pending = this.pendingInvalidations.get(keyspace.keyPrefix)
    if (!pending) {
      pending = { keyspace, tagTimes: new Map() }
      this.pendingInvalidations.set(keyspace.keyPrefix, pending)
    }

    for (const [tag, timestamp] of tagTimes) {
      pending.tagTimes.set(tag, Math.max(pending.tagTimes.get(tag) ?? 0, timestamp))
    }
  }

  private countPending(): number {
    let count = 0
    for (const pending of this.pendingInvalidations.values()) {
      count += pending.tagTimes.size
    }
    return count
  }

  private scheduleReplay(): void {
    if (this.closed || this.replayTimer) {
      return
    }

    this.replayTimer = setTimeout(() => {
      this.replayTimer = null
      void this.replayPendingInvalidations()
    }, DEFAULTS.INVALIDATION_RETRY_DELAY_MS)
    this.replayTimer.unref()
  }

  /**
   * Apply all queued revalidations to the master.
   * On failure the remainder is re-queued. Leftovers are retried on the next
   * "ready" event, or after INVALIDATION_RETRY_DELAY_MS if the master is ready.
   */
  private async replayPendingInvalidations(): Promise<void> {
    const client = this.getReadyMaster()

    if (!client || this.replaying || this.pendingInvalidations.size === 0) {
      return
    }

    this.replaying = true
    const logger = Logger.getInstance()
    const batch = this.pendingInvalidations
    this.pendingInvalidations = new Map()

    try {
      for (const [keyPrefix, { keyspace, tagTimes }] of batch) {
        const deleted = await invalidateTags(client, keyspace, tagTimes)
        batch.delete(keyPrefix)
        logger.warn(`[Redis] Applied ${tagTimes.size} queued tag revalidation(s), deleted ${deleted} entries`)
      }
    } catch (error) {
      logger.error(
        '[Redis] Replaying queued tag revalidations failed, will retry:',
        error instanceof Error ? error.message : error,
      )
      for (const { keyspace, tagTimes } of batch.values()) {
        this.mergePending(keyspace, tagTimes)
      }
    } finally {
      this.replaying = false
      // Covers failures and revalidations queued while this replay was running.
      if (this.pendingInvalidations.size > 0 && this.getReadyMaster()) {
        this.scheduleReplay()
      }
    }
  }

  getReplicaClient(): Redis | null {
    return this.replicaClient
  }

  getCacheState(): CacheState {
    return this.cacheState
  }

  /**
   * Connection stats for monitoring / health checks.
   * pendingRevalidations > 0 means tag revalidations are waiting for the
   * master; alert on it when it stays above zero.
   */
  getStats(): { masterStatus: string; replicaStatus: string; pendingRevalidations: number } {
    return {
      masterStatus: this.masterClient ? this.masterClient.status : 'null',
      replicaStatus: this.replicaClient ? this.replicaClient.status : 'null',
      pendingRevalidations: this.countPending(),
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
    if (this.replayTimer) {
      clearTimeout(this.replayTimer)
      this.replayTimer = null
    }
    for (const wake of [...this.masterReadyWaiters]) {
      wake()
    }

    const pendingCount = this.countPending()
    if (pendingCount > 0) {
      Logger.getInstance().warn(`[Redis] Dropping ${pendingCount} queued tag revalidation(s) on disconnect`)
    }
    this.pendingInvalidations.clear()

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
