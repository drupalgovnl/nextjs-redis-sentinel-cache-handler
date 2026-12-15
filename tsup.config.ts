import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/cache-handlers/remote.ts'],
  format: ['cjs', 'esm'],
  target: 'node18',
  dts: true,
  clean: true,
  sourcemap: true,
  splitting: false,
  external: ['ioredis', 'next'],
})
