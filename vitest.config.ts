import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['./scripts/test-services.ts'],
    testTimeout: 60000,
    hookTimeout: 120000,
    maxWorkers: 4,
    update: process.env.PGSTENCIL_UPDATE === '1' ? 'all' : 'none',
    forceRerunTriggers: [
      '**/packages/*/migrations/*.sql',
      '**/packages/auth/better-auth-migrations/*.sql',
      '**/tests/fixtures/migrations/*.sql',
      '**/compose.yaml',
    ],
    sequence: { concurrent: false },
  },
});
