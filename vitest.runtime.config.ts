import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    config: true, remoteBindings: false,
    miniflare: { cf: false, bindings: { TEST_MIGRATIONS: await readD1Migrations('./migrations') } },
  }))],
  test: { include: ['tests/runtime/**/*.test.ts'] },
});
