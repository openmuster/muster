import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // A template's board module imports `muster` with no install of its own beside it, as `mu --module` loads
  // it: here that is this package's source, one copy with the tests'.
  resolve: { alias: { '@openmuster/muster': fileURLToPath(new URL('./src/index.ts', import.meta.url)) } },
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    // Windows writes to disk and starts processes several times slower: a test there has longer before it times out.
    testTimeout: process.platform === 'win32' ? 90_000 : 30_000,
    pool: 'forks',
  },
})
