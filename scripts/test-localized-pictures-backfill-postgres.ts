import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import {
  buildOfflinePrismaEnv,
  resolveLocalSchemaEngine,
} from '../src/test/offline-postgres-runner-env';
import {
  assertLocalPinnedImageAvailable,
  formatCommandError,
  withDisposablePostgres,
} from './lib/disposable-postgres';

// Pre-staged local immutable digest of postgres:17-alpine; never pull during offline tests.
const LOCALIZED_PICTURES_POSTGRES_IMAGE =
  'postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b';

async function main() {
  // Verify the pinned image exists locally before creating or cleaning up any container.
  assertLocalPinnedImageAvailable(LOCALIZED_PICTURES_POSTGRES_IMAGE);
  // Likewise the Prisma schema engine must already be installed; the CLI must never download it.
  const schemaEngine = resolveLocalSchemaEngine(resolve('node_modules/@prisma/engines'));

  // No dotenv, caller URL or host database: this command owns a fresh, loopback-only container.
  await withDisposablePostgres(
    {
      name: 'localized-pictures',
      database: 'localized_pictures_test',
      image: LOCALIZED_PICTURES_POSTGRES_IMAGE,
    },
    (url) => {
      const env = buildOfflinePrismaEnv(process.env, url, schemaEngine);

      execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
        env,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      // The migrations must describe the schema exactly: exit code 2 means a difference.
      execFileSync(
        process.execPath,
        [
          'node_modules/prisma/build/index.js',
          'migrate',
          'diff',
          '--from-config-datasource',
          '--to-schema',
          'prisma/schema.prisma',
          '--exit-code',
        ],
        { env, stdio: ['ignore', 'inherit', 'inherit'] }
      );
      execFileSync(
        process.execPath,
        [
          'node_modules/vitest/vitest.mjs',
          'run',
          'scripts/lib/localized-pictures-backfill.integration.test.ts',
          '--testTimeout=30000',
        ],
        { env, stdio: ['ignore', 'inherit', 'inherit'] }
      );
    }
  );
}

main().catch((error: unknown) => {
  console.error(formatCommandError(error));
  process.exitCode = 1;
});
