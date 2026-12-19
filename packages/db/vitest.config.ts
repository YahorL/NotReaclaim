import { defineConfig } from 'vitest/config';
import { config as loadEnv } from 'dotenv';

loadEnv({ path: '.env.test' });
const databaseUrl = process.env.TEST_DATABASE_URL ?? '';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/setup-each.ts'],
    env: {
      DATABASE_URL: databaseUrl,
    },
    // Every file shares one database (setup-each.ts truncates it before each test), so the files
    // must run one after another. Vitest 4 dropped poolOptions.forks.singleFork; maxWorkers: 1 runs
    // the files one at a time, and isolation stays on (as it was), so each file still gets fresh
    // module state, including its own Prisma client.
    pool: 'forks',
    maxWorkers: 1,
  },
});
