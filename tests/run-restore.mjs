import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from 'node:test';
import { check, restoreSuites } from './integration-file.mjs';

// node --test exits successfully even when real-postgres.mjs skips the entire suite.
const backup = 'scripts/backup/test/paid-ai-restore.test.mjs';
let passed = 0;
for await (const { type, data } of run({ files: [backup] })) {
  if (type !== 'test:pass' && type !== 'test:fail') continue;
  if (type === 'test:fail' || data.skip || data.todo) {
    console.error(backup, data.name, data.skip || data.todo || data.details.error);
    process.exitCode = 1;
  } else if (data.nesting > 0 && data.details.type !== 'suite') {
    // Only actual cases in the suite, not an empty file reported as a passing test.
    passed++;
  }
}
console.log(`${backup}: ${passed} tests passed`);
if (!passed) process.exitCode = 1;

// Each file starts its own clusters. Run serially and report all failing files.
const dir = mkdtempSync(join(tmpdir(), 'restore-'));
try {
  for (const [i, file] of [...restoreSuites.keys()].entries()) {
    try {
      check(file, process.env, join(dir, `${i}.json`));
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
