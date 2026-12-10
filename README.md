# `@dictu/nextjs-redis-sentinel-cache-handler`

Next.js cache handler backed by `ioredis`, with support for Redis Sentinel, direct Redis connections, tag revalidation, replica reads, and a filesystem fallback when Redis is unavailable.

## Features

- Redis Sentinel support for master/replica setups
- Direct Redis mode for simpler deployments
- Filesystem fallback when Redis is unavailable
- Tag-based invalidation via `revalidateTag()`
- Circuit breaker to avoid repeated failures during Redis outages
- Gzip compression of large cache entries

## Requirements

- Next.js 16 (Next.js 14 and 15 projects can stay on `0.1.x`)
- Node.js 20.9 or later, the same minimum as Next.js 16
- `ioredis` 5 or later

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

| Variable                      | Required      | Description                                                                |
| ----------------------------- | ------------- | -------------------------------------------------------------------------- |
| `REDIS_SENTINEL_URL`          | Sentinel mode | Comma-separated Redis Sentinel URLs.                                       |
| `REDIS_SENTINEL_MASTER_NAME`  | No            | Sentinel master name. Defaults to `myprimary`.                             |
| `REDIS_URL`                   | Direct mode   | Direct Redis connection URL.                                               |
| `REDIS_PASSWORD`              | No            | Password used for Redis and Sentinel.                                      |
| `REDIS_CACHE_PREFIX`          | No            | Key prefix. Defaults to `cache:`.                                          |
| `REDIS_CACHE_DEBUG_LEVEL`     | No            | `0` = silent, `1` = errors, `2` = warnings, `3` = debug.                   |
| `REDIS_CACHE_GZIP`            | No            | `false`, `0`, `off` or `no` disables gzip compression. Enabled by default. |
| `REDIS_CACHE_GZIP_THRESHOLD`  | No            | Minimum entry size in bytes to compress. Defaults to `1000`; `0` = always. |
| `REDIS_ENABLE_AUTOPIPELINING` | No            | `0` = disabled, `1` = enabled                                              |

Use either Sentinel mode or direct mode. If neither `REDIS_SENTINEL_URL` nor `REDIS_URL` is configured, the handler will fall back to the Next.js filesystem cache only.

## Compression

Cache entries are stored as JSON. Entries of at least `REDIS_CACHE_GZIP_THRESHOLD` bytes are gzip-compressed and stored as `gzip:` followed by the base64-encoded data. Smaller entries, and entries that gzip does not make smaller (such as already-compressed images), are stored as plain JSON.

Compressed entries can always be read, even with `REDIS_CACHE_GZIP=false`, so compression can be switched on or off without flushing the cache. An invalid value for either variable is ignored: the default is used and a warning is logged once (visible with `REDIS_CACHE_DEBUG_LEVEL=2` or higher).

## Cache TTL

Each Redis entry expires based on the cache metadata Next.js passes to the handler:

| Entry                          | TTL                                                                                    |
| ------------------------------ | -------------------------------------------------------------------------------------- |
| `fetch()` and `unstable_cache` | Twice the `revalidate` time, so stale data can be served while Next.js revalidates it. |
| Pages and route handlers       | The `expire` time of the entry, after which Next.js no longer serves it.               |
| Optimized images               | 14 days, because Next.js passes no `expire` time for images.                           |

Next.js only passes an `expire` time for pages and route handlers that use `cacheLife()`. TTLs are capped at 14 days, which is also the default when Next.js passes no usable value. Next.js regenerates an expired entry on the next request.

Optimized images only use this handler when `images.customCacheHandler` is `true` in `next.config.js`.

## Upgrading from 0.1.x

- Version `0.2.0` requires Next.js 16 and Node.js 20.9 or later.
- Entries written by `0.1.x` remain readable.
- `0.1.x` cannot read compressed entries. It treats them as invalid, deletes them and regenerates them. To avoid extra renders while old and new instances run side by side, deploy `0.2.0` with `REDIS_CACHE_GZIP=false` first and remove the variable once every instance runs `0.2.0`.
- Rolling back to `0.1.x` is safe: each remaining compressed entry is regenerated once and then stored as plain JSON. For a gradual rollback, set `REDIS_CACHE_GZIP=false` on the `0.2.0` instances first.

## Development

```bash
npm install
npm run typecheck
npm run build
```

## License

EUPL-1.2
