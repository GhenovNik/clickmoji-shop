// @vitest-environment node
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  check,
  CONFIRMED,
  IDENTITY_SQL,
  judge,
  NOT_PROVEN,
  readIdentity,
} from './production-identity.mjs';

// AGE-2098: the workflow that migrates production first proves in which database it is. All values are invented.
const ROW = { system_identifier: '1111', database_oid: '22', timeline_id: 'abc' };
const EXPECTED = createHash('sha256').update('1111/22/abc').digest('hex');
const refused = { ok: false, line: NOT_PROVEN };

const addressOf = (host: string, path = '/shop', query = '?sslmode=disable') => {
  const url = new URL(`postgresql://${host}${path}${query}`);
  url.username = 'somebody';
  url.password = 'something';
  return url.href;
};

describe('the judgement', () => {
  it('confirms the one expected identity', () => {
    expect(judge([ROW], EXPECTED)).toEqual({ ok: true, line: CONFIRMED });
  });

  it.each([
    ['another cluster', { system_identifier: '1112' }],
    ['another database', { database_oid: '23' }],
    ['another branch', { timeline_id: 'abd' }],
  ])('refuses %s', (_what, other) => {
    expect(judge([{ ...ROW, ...other }], EXPECTED)).toEqual(refused);
  });

  it.each(
    Object.keys(ROW).flatMap((part) => [null, undefined, '', ' '].map((value) => [part, value]))
  )('refuses %s that is %j, also when just that is expected, and names the part', (part, value) => {
    const row = { ...ROW, [part as string]: value };
    const same = createHash('sha256').update(Object.values(row).join('/')).digest('hex');
    const line = `${NOT_PROVEN} (empty: ${part})`;
    for (const expected of [EXPECTED, same])
      expect(judge([row], expected)).toEqual({ ok: false, line });
  });

  it.each([
    ['no row', []],
    ['a second row', [ROW, ROW]],
    ['no answer', undefined],
  ])('refuses %s', (_what, rows) => {
    expect(judge(rows as never, EXPECTED)).toEqual(refused);
  });

  it('says nothing about a reading that failed', async () => {
    const denied = async () => {
      throw new Error('permission denied for function pg_control_system');
    };
    expect(await check(denied, EXPECTED)).toEqual(refused);
    expect(await check(async () => [ROW], EXPECTED)).toEqual({ ok: true, line: CONFIRMED });
  });
});

describe('the reading', () => {
  const client = (query: () => Promise<unknown>) => {
    const made = {
      on: vi.fn(),
      connect: vi.fn(async () => {}),
      query: vi.fn(query),
      end: vi.fn(async () => {}),
    };
    // `new` returns the object that the constructor returns.
    const Client = vi.fn(function () {
      return made;
    });
    return { made, Client };
  };

  it('is one connection by the given URL and one SELECT', async () => {
    const { made, Client } = client(async () => ({ rows: [ROW] }));
    const url = addressOf('db.invalid');
    expect(await readIdentity(url, Client as never)).toEqual([ROW]);
    expect(Client).toHaveBeenCalledTimes(1);
    expect(Client).toHaveBeenCalledWith(
      expect.objectContaining({ connectionString: url, ssl: true })
    );
    expect(made.query.mock.calls).toEqual([[IDENTITY_SQL]]);
    expect(IDENTITY_SQL).toMatch(/^SELECT[^;]*$/);
    expect(made.end).toHaveBeenCalledTimes(1);
  });

  it('closes the connection after an error too', async () => {
    const { made, Client } = client(async () => {
      throw new Error('denied');
    });
    await expect(readIdentity(addressOf('db.invalid'), Client as never)).rejects.toThrow('denied');
    expect(made.end).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no URL', undefined],
    ['an empty URL', ''],
    ['blanks', '  '],
    ['no host', 'postgresql:///shop'],
    ['no user', 'postgresql://db.invalid/shop'],
    ['no database', addressOf('db.invalid', '')],
    ['another host in the query', addressOf('db.invalid', '/shop', '?host=127.0.0.1')],
    ['another protocol', 'https://somebody@db.invalid/shop'],
  ])('with %s connects nowhere', async (_what, url) => {
    const { Client } = client(async () => ({ rows: [ROW] }));
    await expect(readIdentity(url as string, Client as never)).rejects.toThrow();
    expect(Client).not.toHaveBeenCalled();
  });
});

describe('the script', () => {
  const run = (env: Record<string, string>) =>
    new Promise<unknown>((resolve) => {
      execFile(
        process.execPath,
        [join(process.cwd(), 'scripts/check-production-identity.mjs')],
        { env: { NODE_ENV: 'test', PATH: process.env.PATH, ...env } as NodeJS.ProcessEnv },
        (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr })
      );
    });
  const failed = { status: 1, stdout: `${NOT_PROVEN}\n`, stderr: '' };

  it('fails without an address, whatever else the environment offers', async () => {
    const other = { PGHOST: '127.0.0.1', PGUSER: 'postgres', PGDATABASE: 'postgres' };
    expect(await run(other)).toEqual(failed);
    expect(await run({ ...other, DATABASE_URL: '' })).toEqual(failed);
  });

  it('fails with one fixed line when nobody answers, or the answer is no PostgreSQL', async () => {
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const host = `127.0.0.1:${port}`;
    try {
      expect(await run({ DATABASE_URL: addressOf(host) })).toEqual(failed);
      expect(await run({ DATABASE_URL: addressOf(host, '/shop', '?sslmode=require') })).toEqual(
        failed
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(await run({ DATABASE_URL: addressOf(host) })).toEqual(failed);
  });

  it('has the expected identity as a constant only', () => {
    const text = readFileSync('scripts/check-production-identity.mjs', 'utf8');
    expect(text).toMatch(/^const PRODUCTION_SHA256 = '[0-9a-f]{64}';$/m);
    expect(text.match(/process\.env\b[.\w[\]]*/g)).toEqual(['process.env.DATABASE_URL']);
    expect(text).not.toMatch(/argv|dotenv/);
  });
});

describe('the workflow', () => {
  const yaml = readFileSync('.github/workflows/migrate-production.yml', 'utf8');
  const [head, ...steps] = yaml
    .replace(/^ *#.*\n/gm, '')
    .split(/^ {6}- /m)
    .map((step) => step.trimEnd());
  const indexOf = (text: string) => steps.findIndex((step) => step.includes(text));

  it('has the proof exactly so, without a condition', () => {
    expect(steps.filter((step) => step.includes('check-production-identity'))).toEqual([
      [
        'name: Prove this is the production database',
        '        env:',
        '          DATABASE_URL: ${{ secrets.PROD_DATABASE_URL }}',
        '        shell: bash',
        '        run: node "$GITHUB_WORKSPACE/scripts/check-production-identity.mjs" 2> /dev/null',
      ].join('\n'),
    ]);
  });

  it('proves before the copy and before the migration, and first of all that have the address', () => {
    const proof = indexOf('check-production-identity');
    expect(proof).toBeGreaterThan(indexOf('npm ci'));
    expect(indexOf('scripts/db-backup.ts')).toBeGreaterThan(proof);
    expect(indexOf('prisma migrate deploy')).toBeGreaterThan(indexOf('scripts/db-backup.ts'));
    expect(indexOf('PROD_DATABASE_URL')).toBe(proof);
    expect(head).not.toContain('DATABASE_URL');
  });

  it('gives the same secret to every step with an address', () => {
    const sources = [...yaml.matchAll(/^ *DATABASE_URL: (.*)$/gm)].map(([, value]) => value);
    expect(sources).toEqual(Array(3).fill('${{ secrets.PROD_DATABASE_URL }}'));
  });

  it('goes on after no failed step', () => {
    expect(yaml).not.toContain('continue-on-error');
    // The one condition is that of the whole job: the typed words and master.
    expect(yaml.match(/^\s*(- )?if: .*$/gm)).toEqual([
      expect.stringContaining(
        "inputs.confirm == 'migrate production' && github.ref == 'refs/heads/master'"
      ),
    ]);
    expect(yaml.match(/^ {2}\w+:$/gm)?.filter((line) => line === '  migrate:')).toHaveLength(1);
  });
});
