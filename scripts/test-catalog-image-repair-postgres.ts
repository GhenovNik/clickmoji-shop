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

const POSTGRES_IMAGE =
  'postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b';

async function main() {
  assertLocalPinnedImageAvailable(POSTGRES_IMAGE);
  const schemaEngine = resolveLocalSchemaEngine(resolve('node_modules/@prisma/engines'));

  await withDisposablePostgres(
    { name: 'catalog-repair', database: 'catalog_repair_test', image: POSTGRES_IMAGE },
    (url) => {
      const env = buildOfflinePrismaEnv(process.env, url, schemaEngine);

      execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
        env,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
      execFileSync(
        process.execPath,
        [
          'node_modules/vitest/vitest.mjs',
          'run',
          'src/lib/services/catalog-image-repair.integration.test.ts',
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
