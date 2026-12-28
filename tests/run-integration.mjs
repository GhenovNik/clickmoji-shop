import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MODAL_FOOTER_DB } from './e2e/fixtures/modal-footer-db-config.ts';

// These are fixture contracts, not a list of tests to run or a shard assignment.
const databases = new Map([
  ['src/lib/account-delete.integration.test.ts', 'account_delete_test'],
  ['src/lib/services/catalog-cleanup.integration.test.ts', 'catalog_cleanup_test'],
  ['src/lib/services/emoji-legacy-ru-locales.integration.test.ts', 'legacy_locales_test'],
  ['src/lib/services/emoji-queue-replace.integration.test.ts', 'queue_replace_test'],
  ['scripts/lib/category-sections.integration.test.ts', 'category_sections_test'],
  ['scripts/lib/import-plan-binding.integration.test.ts', 'category_sections_test'],
  ['scripts/lib/localized-pictures-backfill.integration.test.ts', 'localized_pictures_test'],
  ['scripts/lib/uploadthing-host-backfill.integration.test.ts', 'uploadthing_host_test'],
  ['src/app/api/emoji/delete/route.integration.test.ts', 'stored_image_delete_test'],
  ['src/lib/services/stored-image-deletion.integration.test.ts', 'stored_image_delete_r2_test'],
]);

// Collect even these files: if they disappear or start running, the exception is stale.
const exceptions = new Map([
  [
    'src/lib/picture-budget-open.integration.test.ts',
    'Docker and full Git history for old writers',
  ],
  ['src/lib/picture-budget-restore.integration.test.ts', 'Docker and full Git history for restore'],
]);

const shard = process.argv[2] ?? '1/1';
const [part, total] = shard.split('/').map(Number);
if (!/^\d+\/\d+$/.test(shard) || part < 1 || part > total || process.argv.length > 3) {
  throw new Error('Usage: node tests/run-integration.mjs [part/total]');
}

// Discover independently of Vitest include/exclude and passWithNoTests. Include local additions.
const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '*.integration.test.*'],
  { encoding: 'utf8' }
)
  .split('\0')
  .filter(Boolean);
for (const [file, reason] of exceptions) {
  if (
    !files.includes(file) ||
    !reason ||
    !readFileSync(file, 'utf8').includes('process.env.CLICKMOJI_BACKUP_INTEGRATION')
  ) {
    throw new Error(`Stale integration exception: ${file}`);
  }
}
// Deal large suites first, using Git's stable path order to break ties.
const selected = files
  .map((file) => ({ file, size: statSync(file).size }))
  .sort((a, b) => b.size - a.size)
  .filter((_, index) => index % total === part - 1);
if (!selected.length) throw new Error(`Empty integration shard ${shard}`);
console.log(`PostgreSQL ${shard}: ${selected.length}/${files.length} files`);

const raw = process.env.INTEGRATION_DATABASE_URL;
const port =
  /^postgresql:\/\/modal_footer_fixture@127\.0\.0\.1:(\d{1,5})\/clickmoji_modal_footer_test$/.exec(
    raw
  )?.[1];
if (!port || Number(port) < 1 || Number(port) > 65535) {
  throw new Error(
    'Set INTEGRATION_DATABASE_URL to the disposable loopback fixture (see TESTING_GUIDE.md)'
  );
}
const template = new URL(raw);
template.password = MODAL_FOOTER_DB.password;
const address = (name) => new URL(`/${name}`, template).href;
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: tmpdir(),
  CI: 'true',
  CHECKPOINT_DISABLE: '1',
  DOTENV_CONFIG_PATH: '/dev/null',
  AGE_1896_LOCAL_POSTGRES: '1',
  MODAL_FOOTER_TEST_DATABASE_PORT: port,
  IMAGE_LOCALE_TEST_DATABASE_URL: template.href,
  ADMIN_DELETE_TEST_DATABASE_URL: template.href,
  STORED_IMAGE_TEST_DATABASE_URL: address('stored_image_delete_test'),
  STORED_IMAGE_GUARD_TEST_DATABASE_URL: address('stored_image_delete_r2_test'),
};

// Never migrate, reuse or drop a pre-existing database. Keep the migrated template idle.
function withDatabase(name, options, run) {
  const server = ['-h', template.hostname, '-p', port, '-U', template.username, '-w'];
  execFileSync('createdb', [...server, ...options, name], { env });
  try {
    const url = address(name);
    return run({ ...env, DATABASE_URL: url, DIRECT_URL: url, INTEGRATION_DATABASE_URL: url });
  } finally {
    execFileSync('dropdb', [...server, name], { env });
  }
}

function check(file, testEnv, report) {
  execFileSync(
    process.execPath,
    [
      'node_modules/vitest/vitest.mjs',
      'run',
      '--no-file-parallelism',
      '--testTimeout=120000',
      '--hookTimeout=60000',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${report}`,
      file,
    ],
    { env: testEnv, stdio: 'inherit' }
  );
  const { testResults } = JSON.parse(readFileSync(report, 'utf8'));
  const result = testResults.find((entry) => entry.name === resolve(file));
  if (testResults.length !== 1 || !result?.assertionResults.length) {
    throw new Error(`Missing or empty integration file: ${file}`);
  }
  const reason = exceptions.get(file);
  const expected = reason ? 'skipped' : 'passed';
  const unexpected = result.assertionResults.find((test) => test.status !== expected);
  if (unexpected) {
    throw new Error(
      `${file}: ${unexpected.fullName} was ${unexpected.status}, expected ${expected}`
    );
  }
  if (reason) console.log(`Exception: ${file} — ${reason}`);
  return reason ? 0 : result.assertionResults.length;
}

const start = Date.now();
let passed = 0;
let tests = 0;
withDatabase(MODAL_FOOTER_DB.database, [], (migrationEnv) => {
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: migrationEnv,
    stdio: 'inherit',
  });
  const dir = mkdtempSync(join(tmpdir(), 'integrations-'));
  try {
    for (const [i, { file }] of selected.entries()) {
      console.log(`Running ${file}`);
      const count = withDatabase(
        databases.get(file) ?? 'integration_test',
        ['-T', MODAL_FOOTER_DB.database],
        (testEnv) => check(file, testEnv, join(dir, `${i}.json`))
      );
      if (count) passed++;
      tests += count;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
console.log(
  `PostgreSQL ${shard}: ${passed} files, ${tests} tests, ${selected.length - passed} exceptions, ${(Date.now() - start) / 1000}s`
);
