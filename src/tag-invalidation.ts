/**
 * Tag invalidation against the Redis master.
 *
 * Shared by the cache handler (live revalidateTag calls) and the client
 * manager (replaying revalidations that were queued while the master was
 * unavailable).
 */

import type Redis from 'ioredis'

import { KEY_PREFIXES } from './constants'

type PipelineResults = [error: Error | null, result: unknown][] | null

/**
 * Where a cache handler keeps its tag data.
 *
 * Entries and tag sets are build-scoped; tag revalidation times are not, so a
 * revalidation on one build also reaches pods on the other build during a
 * rolling deploy.
 */
export interface TagKeyspace {
  /** Prefix of cache entries and tag sets, e.g. "cache:b:<buildId>:". */
  keyPrefix: string
  /** Prefix of tag revalidation times, shared by all builds, e.g. "cache:". */
  tagTimePrefix: string
  /** TTL of tag revalidation times, in seconds. */
  tagTimeTtlSeconds: number
}

/**
 * Throw the first command error in a pipeline result.
 *
 * ioredis resolves exec() even when commands fail (including "Connection is
 * closed" when the connection drops mid-pipeline), so errors must be checked
 * per command.
 */
function assertPipelineSucceeded(results: PipelineResults): asserts results is [null, unknown][] {
  if (!results) {
    throw new Error('Redis pipeline returned no results')
  }

  for (const [error] of results) {
    if (error) {
      throw error
    }
  }
}

/**
 * Invalidate all cache entries carrying any of the given tags.
 *
 * Records each tag's revalidation time (checked on reads against an entry's
 * lastModified), deletes the entries currently in the tag sets and removes
 * the tag sets themselves.
 *
 * @param client - A ready master client.
 * @param keyspace - Prefixes and TTL of the handler's tag data.
 * @param tagTimes - Tag → revalidation timestamp (ms since epoch).
 * @returns The number of distinct cache entries deleted.
 * @throws When any Redis command fails; nothing should be assumed applied.
 */
export async function invalidateTags(
  client: Redis,
  keyspace: TagKeyspace,
  tagTimes: ReadonlyMap<string, number>,
): Promise<number> {
  const { keyPrefix, tagTimePrefix, tagTimeTtlSeconds } = keyspace
  const tags = [...tagTimes.keys()]

  if (tags.length === 0) {
    return 0
  }

  // Gather all keys to delete via single pipeline roundtrip.
  const membersPipeline = client.pipeline()
  for (const tag of tags) {
    membersPipeline.smembers(keyPrefix + KEY_PREFIXES.TAGS + tag)
  }
  const membersResults = await membersPipeline.exec()
  assertPipelineSucceeded(membersResults)

  const uniqueKeys = [...new Set(membersResults.flatMap(([, keys]) => keys as string[]))]

  // Timestamps + deletes + tag cleanup in one roundtrip.
  const pipeline = client.pipeline()

  for (const [tag, timestamp] of tagTimes) {
    const tagTimeKey = tagTimePrefix + KEY_PREFIXES.TAG_TIME + tag
    pipeline.set(tagTimeKey, timestamp.toString())
    pipeline.expire(tagTimeKey, tagTimeTtlSeconds)
  }

  if (uniqueKeys.length > 0) {
    pipeline.unlink(...uniqueKeys.map((k) => keyPrefix + k))
  }

  for (const tag of tags) {
    pipeline.del(keyPrefix + KEY_PREFIXES.TAGS + tag)
  }

  assertPipelineSucceeded(await pipeline.exec())

  return uniqueKeys.length
}
