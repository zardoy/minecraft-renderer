import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    setupFiles: ['./vitest.setup.ts'],
    // many tests mesh whole columns: under a second alone, but over the default 5 s when all files run at once on a busy machine
    testTimeout: 20_000
  }
})
