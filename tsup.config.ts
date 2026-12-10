import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  target: 'node20',
  // Polyfills import.meta.url in the CJS build (used by createRequire in cache-handler.ts).
  shims: true,
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  external: ['ioredis', 'next'],
})
