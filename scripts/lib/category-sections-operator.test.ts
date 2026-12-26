// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PICTURE_TABLES, picturePart, PLACE_TABLE } from '../backup/picture-calls.mjs';
import {
  AGE_1465_PRIOR_WAVES,
  createBackupReceipt,
  isLocalCopyUrl,
  OperatorGuardError,
  parseRemoteDatabaseUrl,
  pinRollback,
  sameRemoteTarget,
  verifyPriorWave,
  verifyRollback,
  type PriorWaveSpec,
} from './category-sections-operator';

const REPO_ROOT = process.cwd();
const TSX_CLI = resolve(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
const CLI = resolve(REPO_ROOT, 'scripts/db-categories.ts');
const REMOTE =
  'postgresql://owner-s3cret-value@ep-quiet-sun-123456-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'age-2039-guards-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

describe('database address guards', () => {
  it.each([
    'postgresql://u@localhost:5432/db',
    'postgresql://u@127.0.0.1:5432/db',
    'postgresql://u@[::1]:5432/db',
    'postgresql://u@db.local/db',
    'postgresql://u@db.internal/db',
    'postgresql://u@10.0.0.4/db',
    'postgresql://u@localhost/db?host=%2Ftmp%2Fsocket',
    'postgresql://localhost-free.example/db',
    'mysql://u@db.neon.tech/db',
    'postgresql://u@db.neon.tech/',
    'postgresql://u@db.neon.tech/db?schema=other',
    'not a url',
    '',
  ])('refuses %s as a production target', (value) => {
    expect(parseRemoteDatabaseUrl(value)).toBeNull();
  });

  it('accepts a remote Neon address and compares the pooler with the compute endpoint', () => {
    const supplied = parseRemoteDatabaseUrl(REMOTE);
    expect(supplied).toEqual({
      endpoint: 'ep-quiet-sun-123456.eu-central-1.aws.neon.tech',
      port: '5432',
      database: 'neondb',
    });
    const backup = parseRemoteDatabaseUrl(
      'postgresql://ro@ep-quiet-sun-123456.eu-central-1.aws.neon.tech/neondb?sslmode=require'
    );
    expect(sameRemoteTarget(supplied, backup)).toBe(true);
    expect(
      sameRemoteTarget(supplied, parseRemoteDatabaseUrl('postgresql://ro@other.neon.tech/neondb'))
    ).toBe(false);
    expect(sameRemoteTarget(supplied, null)).toBe(false);
  });

  it('accepts only loopback or socket addresses as a local copy', () => {
    expect(isLocalCopyUrl('postgresql://p@127.0.0.1:5544/x')).toBe(true);
    expect(isLocalCopyUrl('postgresql://p@localhost:5544/x?host=%2Ftmp%2Fs')).toBe(true);
    expect(isLocalCopyUrl(REMOTE)).toBe(false);
    expect(isLocalCopyUrl('postgresql://p@localhost/x?host=db.neon.tech')).toBe(false);
    expect(isLocalCopyUrl(undefined)).toBe(false);
  });
});

describe('prior wave reports', () => {
  const manifest = '[{"batch":"batch-1"}]';
  const spec: PriorWaveSpec = {
    label: 'first wave (594)',
    prefix: 'wave2.',
    created: 594,
    uploaded: 818,
    manifestSha256: sha(manifest),
  };
  const ok = { result: 'ok', readback: true, created: 594, uploaded: 818, conflicts: 0 };

  function wave(report?: object, options: { lock?: boolean; marker?: string } = {}) {
    const root = join(dir, 'wave2.abc');
    mkdirSync(join(root, 'apply-run.one'), { recursive: true });
    writeFileSync(join(root, 'import-manifest.json'), manifest);
    if (report)
      writeFileSync(join(root, 'apply-run.one', 'import-report.json'), JSON.stringify(report));
    if (options.lock) mkdirSync(join(root, '.apply-lock'));
    if (options.marker !== undefined) writeFileSync(join(root, '.apply-started'), options.marker);
    return root;
  }

  it('accepts the latest confirmed report and returns its hash', () => {
    const root = wave(ok, { marker: join(dir, 'wave2.abc', 'apply-run.one') + '\n' });
    const receipt = verifyPriorWave(dir, spec);
    expect(receipt.report).toBe(join(root, 'apply-run.one', 'import-report.json'));
    expect(receipt.sha256).toBe(sha(JSON.stringify(ok)));
  });

  it('refuses when no wave report exists', () => {
    expect(() => verifyPriorWave(dir, spec)).toThrow(/no confirmed import report/);
    wave();
    expect(() => verifyPriorWave(dir, spec)).toThrow(/no confirmed import report/);
  });

  it.each([
    { ...ok, result: 'FAILED_OR_PARTIAL' },
    { ...ok, readback: false },
    { ...ok, created: 593 },
    { ...ok, uploaded: 817 },
    { ...ok, uploaded: undefined },
    { ...ok, conflicts: 1 },
  ])('refuses an unconfirmed report %o', (report) => {
    wave(report);
    expect(() => verifyPriorWave(dir, spec)).toThrow(OperatorGuardError);
  });

  it('refuses a running import, a started run without report and a changed manifest', () => {
    wave(ok, { lock: true });
    expect(() => verifyPriorWave(dir, spec)).toThrow(/running/);
    rmSync(join(dir, 'wave2.abc'), { recursive: true });

    const root = wave(ok, { marker: join(dir, 'wave2.abc', 'apply-run.two') });
    mkdirSync(join(root, 'apply-run.two'));
    expect(() => verifyPriorWave(dir, spec)).toThrow(/did not finish/);
    rmSync(root, { recursive: true });

    wave(ok);
    writeFileSync(join(dir, 'wave2.abc', 'import-manifest.json'), '[]');
    expect(() => verifyPriorWave(dir, spec)).toThrow(/manifest/);
  });

  it('uses the newest report when a wave was retried', () => {
    const root = wave({ ...ok, result: 'FAILED_OR_PARTIAL' });
    mkdirSync(join(root, 'apply-run.two'));
    writeFileSync(join(root, 'apply-run.two', 'import-report.json'), JSON.stringify(ok));
    const old = new Date('2026-12-01T00:00:00Z');
    utimesSync(join(root, 'apply-run.one', 'import-report.json'), old, old);
    expect(verifyPriorWave(dir, spec).report).toBe(
      join(root, 'apply-run.two', 'import-report.json')
    );
  });
});

describe('rollback copy', () => {
  const name = 'clickmoji-20261217T160146Z.dump';
  const dump = 'PGDMP fake dump bytes';
  const start = new Date('2026-12-17T16:01:40Z');

  function backups(meta: Record<string, unknown> = {}) {
    const backupsDir = join(dir, 'backups');
    mkdirSync(join(backupsDir, 'meta'), { recursive: true });
    writeFileSync(join(backupsDir, name), dump);
    writeFileSync(
      join(backupsDir, 'meta', `${name}.json`),
      JSON.stringify({
        name,
        createdAt: '2026-12-17T16:01:46.047Z',
        verify: 'ok',
        verifyScope: 'plaintext',
        encrypted: false,
        sizeBytes: dump.length,
        sha256: sha(dump),
        ...meta,
      })
    );
    const statusFile = join(dir, 'status.tsv');
    const old =
      '2026-12-17T15:12:37.061Z\tok\tsize=1 verify=ok file=clickmoji-20261217T151230Z.dump prune=ok\n';
    writeFileSync(
      statusFile,
      old + `2026-12-17T16:01:50.785Z\tok\tsize=${dump.length} verify=ok file=${name} prune=ok\n`
    );
    const run = join(dir, 'run');
    mkdirSync(run);
    writeFileSync(join(run, 'backup-start.txt'), '2026-12-17T16:01:40Z\n');
    return { backupsDir, statusFile, run, offset: Buffer.byteLength(old) };
  }

  const receiptFor = (fixture: ReturnType<typeof backups>) =>
    createBackupReceipt({
      statusFile: fixture.statusFile,
      backupsDir: fixture.backupsDir,
      offset: fixture.offset,
      start,
      receiptPath: join(fixture.run, 'backup-receipt.json'),
      now: new Date('2026-12-17T16:05:00Z'),
    });

  it.each(['ok-references', 'ok-families'])('accepts the record of a copy with %s', (verify) => {
    expect(receiptFor(backups({ verify })).verify).toBe('ok');
  });

  it('accepts ok-pictures only with complete data of the picture budget', () => {
    const counts = Object.fromEntries(
      PICTURE_TABLES.map((table) => [table, table === PLACE_TABLE ? 1 : 0])
    );
    const pictureCalls = picturePart([]);
    const sound = backups({ verify: 'ok-pictures', counts, pictureCalls });
    expect(receiptFor(sound).verify).toBe('ok');
    const damaged: Record<string, unknown>[] = [
      { counts },
      { pictureCalls },
      { pictureCalls, counts: { ...counts, [PLACE_TABLE]: 0 } },
      ...PICTURE_TABLES.map((table) => ({
        pictureCalls,
        counts: { ...counts, [table]: undefined },
      })),
    ];
    for (const record of damaged) {
      rmSync(sound.run, { recursive: true });
      const fixture = backups({ verify: 'ok-pictures', ...record });
      expect(() => receiptFor(fixture)).toThrow('complete data of the picture budget');
    }
  });

  it.each(['suspicious', 'ok-reference', true, undefined])('refuses verify %s', (verify) => {
    expect(() => receiptFor(backups({ verify }))).toThrow();
  });

  it('accepts one fresh verified backup and pins an independent copy', () => {
    const fixture = backups();
    const pinned = pinRollback(fixture.run, receiptFor(fixture));
    expect(pinned).toBe(join(fixture.run, 'rollback', name));
    expect(statSync(pinned).ino).not.toBe(statSync(join(fixture.backupsDir, name)).ino);
    expect(verifyRollback(fixture.run)).toMatchObject({ sha256: sha(dump) });
  });

  it('refuses a backup older than the run, a failed line or a digest mismatch', () => {
    let fixture = backups({ createdAt: '2026-12-17T15:00:00.000Z' });
    expect(() => receiptFor(fixture)).toThrow(/not from this run/);
    rmSync(dir, { recursive: true });
    mkdirSync(dir);

    fixture = backups({ sha256: sha('other') });
    expect(() => receiptFor(fixture)).toThrow(/SHA-256/);
    rmSync(dir, { recursive: true });
    mkdirSync(dir);

    fixture = backups();
    expect(() => receiptFor({ ...fixture, offset: 0 })).toThrow(/exactly one new/);
  });

  it('refuses to proceed without a pinned copy that matches the receipt', () => {
    const fixture = backups();
    expect(() => verifyRollback(fixture.run)).toThrow(/receipt is missing/);
    const receipt = receiptFor(fixture);
    expect(() => verifyRollback(fixture.run)).toThrow(/pinned dump is missing/);
    pinRollback(fixture.run, receipt);
    writeFileSync(join(fixture.run, 'rollback', name), 'PGDMP tampered bytes!');
    expect(() => verifyRollback(fixture.run)).toThrow(/does not match/);
  });

  it('refuses a hard link to the source instead of a copy', () => {
    const fixture = backups();
    receiptFor(fixture);
    mkdirSync(join(fixture.run, 'rollback'));
    linkSync(join(fixture.backupsDir, name), join(fixture.run, 'rollback', name));
    expect(() => verifyRollback(fixture.run)).toThrow(/not independent/);
  });
});

describe('db-categories add-age-2039-categories guards', () => {
  function cli(args: string[], url?: string) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.DATABASE_URL;
    if (url === undefined) delete env.AGE2039_DATABASE_URL;
    else env.AGE2039_DATABASE_URL = url;
    return spawnSync(process.execPath, [TSX_CLI, CLI, 'add-age-2039-categories', ...args], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
  }

  it('refuses a local address for production before any other step', () => {
    const result = cli(
      ['--target', 'production', '--apply', '--run', dir],
      'postgresql://p@127.0.0.1:5432/x'
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Local, malformed or unsupported database address refused');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses production without confirmed first and second wave reports', () => {
    const result = cli(
      ['--target', 'production', '--apply', '--run', dir, '--batches-root', dir],
      REMOTE
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('first wave (594): no confirmed import report');
    expect(result.stdout + result.stderr).not.toContain('s3cret-value');
    expect(readdirSync(dir)).toEqual([]);
  });

  it('refuses a remote address for a local copy and an unknown target', () => {
    expect(cli(['--target', 'local-copy'], REMOTE).stderr).toContain('local-copy accepts only');
    expect(cli(['--target', 'staging'], REMOTE).status).toBe(2);
    expect(cli(['--target', 'production'], undefined).status).toBe(2);
  });
});

describe('the second AGE-1465 wave is pinned at 360 (operator decision of 2026-12-17)', () => {
  const second = AGE_1465_PRIOR_WAVES[1];
  const NEW_SHA = '34ca81e0728df38d38f38c70f88cdca582b20a5298486b695f53e5542a6b27a4';
  const OLD_SHA = '1cb9ab2e04527941e521e792ab64b26a1279a8cb787bad3ed24efb5a6d48b807';
  const report360 = { result: 'ok', readback: true, created: 360, uploaded: 542, conflicts: 0 };

  it('expects exactly created=360, uploaded=542 and manifest 34ca81e0', () => {
    expect(second).toMatchObject({
      prefix: 'age-1465-nb3-wave3.',
      created: 360,
      uploaded: 542,
      manifestSha256: NEW_SHA,
    });
    expect(AGE_1465_PRIOR_WAVES[0]).toMatchObject({ created: 594, uploaded: 818 });
  });

  // The manifests are stand-ins whose SHA-256 takes the place of the pinned one; the counts are the
  // pinned ones, so only the manifest identity is substituted.
  function wave3(report: object, manifest: string) {
    const root = join(dir, 'age-1465-nb3-wave3.x');
    mkdirSync(join(root, 'apply-run.one'), { recursive: true });
    writeFileSync(join(root, 'import-manifest.json'), manifest);
    writeFileSync(join(root, 'apply-run.one', 'import-report.json'), JSON.stringify(report));
  }
  const live = '[{"batch":"text-710","cells":"without rye"}]';
  const pinned = { ...second, manifestSha256: sha(live) };

  it('accepts a 360/542 report of the live manifest', () => {
    wave3(report360, live);
    expect(verifyPriorWave(dir, pinned).label).toBe('second wave (360)');
  });

  it.each([
    { ...report360, created: 361 },
    { ...report360, created: 361, uploaded: 544 },
    { ...report360, uploaded: 544 },
  ])('refuses the old 361-cell report %o', (report) => {
    wave3(report, live);
    expect(() => verifyPriorWave(dir, pinned)).toThrow(/created=360, uploaded=542/);
  });

  it('refuses a report next to another manifest (the old 361-cell one included)', () => {
    wave3(report360, '[{"batch":"text-710","cells":"with rye"}]');
    expect(() => verifyPriorWave(dir, pinned)).toThrow(/manifest/);
    expect(OLD_SHA).not.toBe(second.manifestSha256);
  });

  const realWave = join(homedir(), 'Projects/clickmoji-batches/age-1465-nb3-wave3.IHNiAc0Z');
  it.skipIf(!existsSync(join(realWave, 'approved-before-rye-exclusion/import-manifest.json')))(
    'with the real manifests: the live one passes, the pre-exclusion one is refused',
    () => {
      wave3(report360, readFileSync(join(realWave, 'import-manifest.json'), 'utf8'));
      expect(verifyPriorWave(dir, second).label).toBe('second wave (360)');
      writeFileSync(
        join(dir, 'age-1465-nb3-wave3.x', 'import-manifest.json'),
        readFileSync(join(realWave, 'approved-before-rye-exclusion/import-manifest.json'))
      );
      expect(() => verifyPriorWave(dir, second)).toThrow(/manifest/);
    }
  );
});
