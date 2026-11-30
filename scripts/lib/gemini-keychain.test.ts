// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const secret = 'synthetic-secret-never-log-7943';
let dir: string;
const wrapper = join(process.cwd(), 'scripts/with-gemini-key.sh');

beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'gemini-key-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function security(body: string) {
  const file = join(dir, 'security');
  writeFileSync(
    file,
    `#!/bin/bash\nprintf '%s\\n' "$@" > "$TEST_DIR/args"\nif [[ ${'${GEMINI_API_KEY+x}'} ]]; then touch "$TEST_DIR/leaked-env"; fi\n${body}\n`
  );
  chmodSync(file, 0o700);
}

function invoke(...args: string[]) {
  return spawnSync('/bin/bash', ['-x', wrapper, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      TEST_DIR: dir,
      GEMINI_API_KEY: secret,
    },
    timeout: 30000,
  });
}

describe('Gemini Keychain wrapper', () => {
  it('uses Keychain without exposing keys via xtrace, argv, output or security environment', () => {
    security(`printf '%s\\n' '${secret}'`);
    // Unknown batch prevents any request, even if a real SDK is installed.
    const result = invoke('--execute', '--only', 'batch-999');
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(result.stdout + result.stderr).toContain('Generation failed');
    expect(readFileSync(join(dir, 'args'), 'utf8').trim().split('\n')).toEqual([
      'find-generic-password',
      '-s',
      'gemini-api-clickmojo',
      '-w',
    ]);
    expect(existsSync(join(dir, 'leaked-env'))).toBe(false);
  }, 15000);

  it('never accesses Keychain in dry run', () => {
    security('exit 99');
    const result = invoke('--dry-run', '--only', 'batch-999');
    expect(result.status).toBe(1);
    expect(existsSync(join(dir, 'args'))).toBe(false);
    expect(result.stdout + result.stderr).not.toContain(secret);
  });

  it.each([
    ['empty', "printf '\\n'"],
    ['failure with sensitive stderr', `printf '%s\\n' '${secret}' >&2; exit 1`],
    ['failure after stdout', `printf '%s\\n' '${secret}'; exit 1`],
  ])('fails closed for %s', (_name, body) => {
    security(body);
    const result = invoke('--execute', '--only', 'batch-999');
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('Generation failed');
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(existsSync(join(dir, 'leaked-env'))).toBe(false);
  });
});
