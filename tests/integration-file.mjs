import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The native PostgreSQL shards collect these as skipped. CI's restore job must run every case.
export const restoreSuites = new Map([
  [
    'src/lib/picture-budget-open.integration.test.ts',
    'restore: Docker and Git history to run pre-accounting writers across open/close',
  ],
  [
    'src/lib/picture-budget-restore.integration.test.ts',
    'restore: Docker for real backup/restore and Git history to test old writers on the copy',
  ],
]);

export function check(file, testEnv, report, reason) {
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
