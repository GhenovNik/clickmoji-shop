import { execFileSync } from 'node:child_process';
import { withDisposablePostgres } from './lib/disposable-postgres';
import { POSTGRES_DOCKER_IMAGE } from './postgres-docker-image';

// No dotenv, caller URL or host database: this command owns a fresh, loopback-only container.
// Arguments go to vitest: test files, or -t with the name of a test.
const files = process.argv.slice(2).filter((argument) => argument.endsWith('.test.ts'));
const rest = process.argv.slice(2).filter((argument) => !files.includes(argument));

await withDisposablePostgres(
  {
    name: 'personal-emoji',
    database: 'personal_emoji_test',
    image: POSTGRES_DOCKER_IMAGE,
    pull: true,
  },
  (url) => {
    const env = { ...process.env, DATABASE_URL: url, INTEGRATION_DATABASE_URL: url };
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
      env,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    execFileSync(
      process.execPath,
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        ...(files.length > 0
          ? files
          : [
              'src/lib/personal-emoji.integration.test.ts',
              'src/lib/personal-emoji-early.integration.test.ts',
              'src/lib/personal-emoji-saved.integration.test.ts',
              'src/lib/personal-emoji-tools.integration.test.ts',
              'src/lib/personal-emoji-replace.integration.test.ts',
            ]),
        ...rest,
      ],
      { env, stdio: 'inherit' }
    );
  }
);
