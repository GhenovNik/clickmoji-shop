// @vitest-environment node
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const root = process.cwd();
const tsxCli = createRequire(import.meta.url).resolve('tsx/cli');
const backupScript = resolve(root, 'scripts', 'db-backup.ts');
const restoreScript = resolve(root, 'scripts', 'db-restore.ts');
const transferScript = resolve(root, 'scripts', 'db-transfer.ts');

let workDir: string;
let argsFile: string;
let env: NodeJS.ProcessEnv;

function dockerArgs(): string[] {
  return readFileSync(argsFile, 'utf8').trim().split('\n');
}

function runScript(
  script: string,
  args: string[],
  overrides: Record<string, string | undefined> = {}
) {
  // Use Vitest's Node so the isolated environment needs no PATH shim configuration.
  return spawnSync(process.execPath, [tsxCli, script, ...args], {
    cwd: workDir,
    env: { ...env, ...overrides } as NodeJS.ProcessEnv,
    encoding: 'utf8',
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'clickmoji-db-backup-test-'));
  const binDir = join(workDir, 'bin');
  argsFile = join(workDir, 'docker-args.txt');
  mkdirSync(binDir, { recursive: true });

  writeFileSync(
    join(binDir, 'docker'),
    `#!/bin/sh
printf '%s\n' "$@" > "$DOCKER_ARGS_FILE"
for arg in "$@"; do
  case "$arg" in /backups/*.partial) printf 'synthetic dump' > ".\${arg}";; esac
done
exit "\${DOCKER_EXIT_CODE:-0}"
`,
    { mode: 0o700 }
  );
  for (const tool of ['pg_ctl', 'psql', 'pg_controldata', 'pg_restore']) {
    writeFileSync(join(binDir, tool), '#!/bin/sh\nprintf "%s\n" "$0" >> "$0.calls"\nexit 99\n', {
      mode: 0o700,
    });
  }

  env = {
    PATH: `${binDir}:${process.env.PATH ?? ''}`,
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:synthetic-password@127.0.0.1:1/clickmoji?schema=public',
    DOCKER_ARGS_FILE: argsFile,
  };
  writeFileSync(join(workDir, 'neon-export.json'), '{"categories":[]}');
});

beforeEach(() => {
  rmSync(argsFile, { force: true });
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('database backup uses the PostgreSQL 17 client image', () => {
  it('runs pg_dump in postgres:17-alpine', { timeout: 60_000 }, () => {
    const result = runScript(backupScript, ['nightly']);

    expect(result.status, result.stderr).toBe(0);
    const args = dockerArgs();
    expect(args).toContain('postgres:17-alpine');
    expect(args).not.toContain('postgres:16-alpine');
    expect(args.slice(-6, -5)).toEqual(['postgres:17-alpine']);
    expect(args.slice(-5, -1)).toEqual(['pg_dump', '--no-password', '-Fc', '-f']);
    expect(args.at(-1)).toMatch(/^\/backups\/nightly\.dump\..+\.partial$/);
    expect(readFileSync(join(workDir, 'backups/nightly.dump'), 'utf8')).toBe('synthetic dump');
    expect(readdirSync(join(workDir, 'backups'))).toEqual(['nightly.dump']);
  });

  it('reports a non-zero docker exit as a backup failure', { timeout: 60_000 }, () => {
    const result = runScript(backupScript, ['failed'], { DOCKER_EXIT_CODE: '3' });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Backup failed');
    expect(
      readdirSync(join(workDir, 'backups')).filter((name) => name.startsWith('failed'))
    ).toEqual([]);
  });

  it('fails closed without DATABASE_URL and never calls docker', { timeout: 60_000 }, () => {
    const unusedArgsFile = join(workDir, 'docker-args-unused.txt');
    const result = runScript(backupScript, ['nightly'], {
      DATABASE_URL: '',
      DOCKER_ARGS_FILE: unusedArgsFile,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('DATABASE_URL is not set');
    expect(result.stderr).not.toContain('postgresql://');
    expect(existsSync(unusedArgsFile)).toBe(false);
  });
});

describe('database writes require an admitted local target', () => {
  it.each([
    ['restore', restoreScript, ['fixture.dump']],
    ['import', transferScript, ['import-to-local']],
    ['direct transfer', transferScript, ['migrate-data']],
  ] as const)(
    'rejects %s without a target before invoking any PostgreSQL tool',
    (_, script, args) => {
      const result = runScript(script, [...args], {
        DB_TRANSFER_SOURCE_URL: env.DATABASE_URL,
        DB_TRANSFER_TARGET_URL: env.DATABASE_URL,
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('Set CLICKMOJI_LOCAL_TARGET');
      expect(result.stderr).not.toContain('synthetic-password');
      expect(readdirSync(join(workDir, 'bin')).filter((name) => name.endsWith('.calls'))).toEqual(
        []
      );
      expect(existsSync(argsFile)).toBe(false);
    }
  );
});
