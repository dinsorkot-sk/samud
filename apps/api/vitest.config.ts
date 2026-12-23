import { configDefaults, defineConfig } from 'vitest/config';

// Default `vitest run` config, only limiting parallelism: every test file boots Nest + PGlite
// (hundreds of MB each), so unbounded workers (plus turbo running other packages) hit OOM and timeouts.
export default defineConfig({
  test: {
    pool: 'forks',
    maxWorkers: 2,
    // Real-PostgreSQL files require their own global setup and run via vitest.pg.config.ts.
    // Leave the normal discovery pattern intact for every other API test.
    exclude: [...configDefaults.exclude, '**/test/pg/**'],
  },
});
