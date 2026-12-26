import { execFileSync } from 'node:child_process';
import { withDisposablePostgres } from './lib/disposable-postgres';
import { POSTGRES_DOCKER_IMAGE } from './postgres-docker-image';

// No dotenv, caller URL or host database: this command owns a fresh, loopback-only container.
await withDisposablePostgres(
  {
    name: 'account-delete',
    database: 'account_delete_test',
    image: POSTGRES_DOCKER_IMAGE,
    pull: true,
  },
  (url) => {
    const env = { ...process.env, DATABASE_URL: url, INTEGRATION_DATABASE_URL: url };
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env,
      stdio: 'inherit',
    });
    execFileSync(
      process.execPath,
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        'src/lib/account-delete.integration.test.ts',
        '--testTimeout=20000',
      ],
      { env, stdio: 'inherit' }
    );
  }
);
