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
const POSTGRES_IMAGE =
  'postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b';

async function main() {
  assertLocalPinnedImageAvailable(POSTGRES_IMAGE);
  const schemaEngine = resolveLocalSchemaEngine(resolve('node_modules/@prisma/engines'));
  await withDisposablePostgres(
    { name: 'age1919-race', database: 'age1919_race', image: POSTGRES_IMAGE },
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
          'scripts/lib/age-1919-apply.integration.test.ts',
          '--testTimeout=60000',
        ],
        { env, stdio: ['ignore', 'inherit', 'inherit'] }
      );
    }
  );
}

main().catch((error) => {
  console.error(formatCommandError(error));
  process.exit(1);
});
