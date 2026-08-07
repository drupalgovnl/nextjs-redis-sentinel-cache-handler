# `@dictu/nextjs-redis-sentinel-cache-handler`

Next.js cache handler backed by `ioredis`, with support for Redis Sentinel, direct Redis connections, tag revalidation, replica reads, and a filesystem fallback when Redis is unavailable.

The package root export is the classic Next.js `cacheHandler`. The `cache-handlers/remote` subpath export is for the Next.js 16 `cacheHandlers` API used by `use cache: remote`.

## Features

- Redis Sentinel support for master/replica setups
- Direct Redis mode for simpler deployments
- Filesystem fallback when Redis is unavailable
- Tag-based invalidation via `revalidateTag()`
- Circuit breaker to avoid repeated failures during Redis outages

## Install

```bash
npm install @dictu/nextjs-redis-sentinel-cache-handler ioredis
```

`next` is a peer dependency and is expected to already be present in your Next.js app.

## Usage

Configure your Next.js app to use the package root export as the classic cache handler:

```js
// next.config.js
module.exports = {
  cacheHandler: require.resolve('@dictu/nextjs-redis-sentinel-cache-handler'),
  cacheMaxMemorySize: 0,
}
```

For Next.js 16 remote cache handlers, configure both the classic handler and the remote cache handler:

```js
// next.config.js
module.exports = {
  cacheHandler: require.resolve('@dictu/nextjs-redis-sentinel-cache-handler'),
  cacheMaxMemorySize: 0,
  cacheHandlers: {
    remote: require.resolve(
      '@dictu/nextjs-redis-sentinel-cache-handler/cache-handlers/remote'
    ),
  },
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
| `REDIS_ENABLE_AUTOPIPELINING` | No            | `0` = disabled, `1` = enabled                            |

Use either Sentinel mode or direct mode. If neither `REDIS_SENTINEL_URL` nor `REDIS_URL` is configured, the handler will fall back to the Next.js filesystem cache only.

## Development

```bash
npm install
npm run format:check
npm run typecheck
npm test
npm run build
```

## License

EUPL-1.2
