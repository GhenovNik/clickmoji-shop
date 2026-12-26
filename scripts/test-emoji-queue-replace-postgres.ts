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
const QUEUE_REPLACE_POSTGRES_IMAGE =
  'postgres@sha256:266d3c257594e195b309ae9d1805e54c788f1d7b375f56bf6c367aac6c917e7b';

// Runs the AGE-1667 C6 queue test (144 targets, replacements, CLI) on a fresh loopback container.
// Like the legacy-locales runner: no dotenv, no caller URL, no network pull, container removed after.

async function main() {
  assertLocalPinnedImageAvailable(QUEUE_REPLACE_POSTGRES_IMAGE);
  const schemaEngine = resolveLocalSchemaEngine(resolve('node_modules/@prisma/engines'));

  await withDisposablePostgres(
    { name: 'queue-replace', database: 'queue_replace_test', image: QUEUE_REPLACE_POSTGRES_IMAGE },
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
          'src/lib/services/emoji-queue-replace.integration.test.ts',
          '--testTimeout=120000',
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
