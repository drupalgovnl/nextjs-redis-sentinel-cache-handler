# `@dictu/nextjs-redis-sentinel-cache-handler`

Next.js cache handler backed by `ioredis`, with support for Redis Sentinel, direct Redis connections, tag revalidation, replica reads, an in-memory LRU tier for hot entries, and a filesystem fallback when Redis is unavailable.

## Features

- Redis Sentinel support for master/replica setups
- Direct Redis mode for simpler deployments
- Filesystem fallback when Redis is unavailable
- Tag-based invalidation via `revalidateTag()`
- Circuit breaker to avoid repeated failures during Redis outages
- In-memory LRU tier that serves hot entries without a Redis round-trip

## Install

```bash
npm install @dictu/nextjs-redis-sentinel-cache-handler ioredis
```

`next` is a peer dependency and is expected to already be present in your Next.js app.

## Usage

Configure your Next.js app to use the package as its cache handler:

```js
// next.config.js
module.exports = {
  cacheHandler: require.resolve('@dictu/nextjs-redis-sentinel-cache-handler'),
  cacheMaxMemorySize: 0,
}
```

## Configuration

### Sentinel mode

```bash
REDIS_SENTINEL_URL=redis://sentinel-1:26379,redis://sentinel-2:26379,redis://sentinel-3:26379
REDIS_SENTINEL_MASTER_NAME=myprimary
REDIS_PASSWORD=your-password
REDIS_CACHE_PREFIX=cache:
REDIS_CACHE_DEBUG_LEVEL=0
REDIS_ENABLE_AUTOPIPELINING=0
```

### Direct Redis mode

```bash
REDIS_URL=redis://redis-host:6379
REDIS_PASSWORD=your-password
REDIS_CACHE_PREFIX=cache:
REDIS_CACHE_DEBUG_LEVEL=0
```

## Environment variables

| Variable                      | Required      | Description                                              |
| ----------------------------- | ------------- | -------------------------------------------------------- |
| `REDIS_SENTINEL_URL`          | Sentinel mode | Comma-separated Redis Sentinel URLs.                     |
| `REDIS_SENTINEL_MASTER_NAME`  | No            | Sentinel master name. Defaults to `myprimary`.           |
| `REDIS_URL`                   | Direct mode   | Direct Redis connection URL.                             |
| `REDIS_PASSWORD`              | No            | Password used for Redis and Sentinel.                    |
| `REDIS_CACHE_PREFIX`          | No            | Key prefix. Defaults to `cache:`.                        |
| `REDIS_CACHE_DEBUG_LEVEL`     | No            | `0` = silent, `1` = errors, `2` = warnings, `3` = debug. |
| `REDIS_ENABLE_AUTOPIPELINING` | No            | `1` = enabled. Defaults to disabled.                     |
| `REDIS_CACHE_LRU_ENABLED`     | No            | `0` = disabled. Defaults to enabled.                     |
| `REDIS_CACHE_LRU_MAX`         | No            | Max entries in the in-memory tier. Defaults to `1000`.   |
| `REDIS_CACHE_LRU_MAX_SIZE`    | No            | Approx. memory budget in bytes. Defaults to 50 MB.       |
| `REDIS_CACHE_LRU_TTL_MS`      | No            | In-memory entry TTL in ms. Defaults to `5000`.           |

Use either Sentinel mode or direct mode. If neither `REDIS_SENTINEL_URL` nor `REDIS_URL` is configured, the handler will fall back to the Next.js filesystem cache only.

## In-memory LRU tier

Setting a custom `cacheHandler` disables Next.js's built-in in-memory ISR cache, so without this tier every request pays a Redis round-trip plus a full JSON deserialization — even for hot pages. The LRU tier restores a process-local fast path: entries are stored already deserialized, so a memory hit skips both the Redis read and the `JSON.parse`.

- Bounded by entry count (`REDIS_CACHE_LRU_MAX`) and an approximate byte budget (`REDIS_CACHE_LRU_MAX_SIZE`).
- Entries expire after a short TTL (`REDIS_CACHE_LRU_TTL_MS`) so a `revalidateTag()` on another instance cannot keep a stale copy alive for long.
- Memory hits still honor tag revalidation: stale entries are evicted locally and re-fetched through the Redis path.
- Disable it entirely with `REDIS_CACHE_LRU_ENABLED=0`.

## Development

```bash
npm install
npm run typecheck
npm run build
```

## License

EUPL-1.2
