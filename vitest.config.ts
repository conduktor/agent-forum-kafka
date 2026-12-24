import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['packages/**/*.test.ts'] } },
      // Against the live stack: each file has its own project, so they run side by side
      { test: { name: 'proofs', include: ['proofs/*.proof.ts'], testTimeout: 60_000, hookTimeout: 60_000 } },
    ],
  },
})
