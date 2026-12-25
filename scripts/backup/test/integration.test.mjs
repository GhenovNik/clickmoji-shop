// Integration test with a real, disposable PostgreSQL 17 container and synthetic fixtures.
// Runs only when CLICKMOJI_BACKUP_INTEGRATION=1 and docker is reachable; otherwise skipped.
// The source is a local container created here and removed afterwards; no production or
// Neon database is involved. Credentials and keys are generated at runtime and never printed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { buildImageArgs, CONTAINER_DIR, DockerRunner } from '../docker.mjs';
import { Ledger } from '../ledger.mjs';
import { removeTemp } from '../pipeline.mjs';
import { libpqEnv, LIBPQ_ENV_NAMES } from '../config.mjs';
import {
  EXIT,
  LEDGER_NAME,
  LOCK_NAME,
  MESSAGES,
  POSTGRES_BASE_IMAGE,
  TOOLS_IMAGE,
  VERIFY_FAMILIES,
} from '../constants.mjs';
import { RETENTION_TABLES } from '../retention-tables.mjs';
import { listCopies, lockIsFree, makeSandbox, readStatus, seedBackups } from './helpers.mjs';

const enabled = process.env.CLICKMOJI_BACKUP_INTEGRATION === '1';
const dockerUp =
  enabled && spawnSync('docker', ['version', '--format', '{{.Server.Version}}']).status === 0;

const docker = (args, options = {}) => spawnSync('docker', args, { encoding: 'utf8', ...options });

// The real migrations of the families, over the few columns of older tables that they build on.
const migration = (name) =>
  readFileSync(
    new URL(`../../../prisma/migrations/${name}/migration.sql`, import.meta.url),
    'utf8'
  );
const FAMILY_SQL = `
CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, image text);
CREATE TABLE products (id text PRIMARY KEY, "isGlobal" boolean NOT NULL DEFAULT false, "createdById" text);
CREATE TABLE product_variants (id text PRIMARY KEY, "productId" text NOT NULL REFERENCES products ON DELETE CASCADE);
${migration('20261224200000_add_family_tables')}
${migration('20261224220000_add_family_removals')}`;

const SCHEMA_SQL = `
${FAMILY_SQL}
CREATE TABLE "User" (id serial PRIMARY KEY, email text NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE "Product" (id serial PRIMARY KEY, title text NOT NULL);
CREATE TABLE _prisma_migrations (
  id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz,
  migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz,
  started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0);
INSERT INTO _prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count)
  VALUES ('1', 'x', now(), '20261101000000_init', 1),
         ('2', 'y', now(), '20261124000000_add_ai_monthly_budgets', 1);
INSERT INTO "User" (email) SELECT 'user' || g || '@example.invalid' FROM generate_series(1, 50) g;
INSERT INTO "Product" (title) SELECT 'synthetic ' || g FROM generate_series(1, 7) g;
-- A second schema: every user schema is compared, not only public.
CREATE SCHEMA audit;
CREATE TABLE audit.event (id serial PRIMARY KEY, kind text NOT NULL);
INSERT INTO audit.event (kind) SELECT 'synthetic' FROM generate_series(1, 3) g;
-- Bulk rows make the restore take long enough to interrupt while it is running.
CREATE TABLE "Bulk" (id serial PRIMARY KEY, payload text NOT NULL);
INSERT INTO "Bulk" (payload) SELECT repeat(md5(g::text), 8) FROM generate_series(1, 150000) g;
`;

// Containers this tool starts are named clickmoji-backup-<step>-<hex>. The source container of
// this test is clickmoji-backup-itest-<hex> and is deliberately not matched.
const TOOL_STEPS = '(dump|verify|encrypt|cleanup)';
const namedToolContainers = (step = TOOL_STEPS) =>
  docker(['ps', '-a', '--filter', `name=^clickmoji-backup-${step}-`, '--format', '{{.Names}}'])
    .stdout.split('\n')
    .filter(Boolean);

// Resolves with `fallback` when `promise` has not settled after `ms`; the timer never keeps a settled wait alive.
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

async function waitUntil(check, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
}

// Every file under a directory, for finding plaintext or scratch left behind.
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(path.join(dir, entry.name)) : [path.join(dir, entry.name)]
  );
}

describe(
  'integration: real docker, disposable PostgreSQL 17',
  { skip: !dockerUp && 'set CLICKMOJI_BACKUP_INTEGRATION=1 and start Docker' },
  () => {
    const sandbox = makeSandbox();
    // Scope observation and emergency cleanup to this suite's bind mounts.
    const sandboxComponent = '/' + path.basename(sandbox.root) + '/';
    const toolContainers = (step) =>
      namedToolContainers(step).filter((name) => {
        const mounts = docker([
          'inspect',
          '--format',
          '{{range .Mounts}}{{println .Source}}{{end}}',
          name,
        ]);
        return mounts.status === 0 && mounts.stdout.includes(sandboxComponent);
      });

    // Whatever a test did, the source container and the sandbox are gone when the suite ends.
    after(() => {
      docker(['rm', '-f', container]);
      sandbox.cleanup();
    });
    const container = `clickmoji-backup-itest-${crypto.randomBytes(4).toString('hex')}`;
    const password = crypto.randomBytes(16).toString('hex');
    const state = { url: null, host: '127.0.0.1', identity: null };

    it('builds the tools image and starts a source container with synthetic fixtures', () => {
      assert.equal(docker(buildImageArgs()).status, 0, 'tools image built from the pinned base');
      const run = docker(
        [
          'run',
          '-d',
          '--rm',
          '--name',
          container,
          '-e',
          'POSTGRES_PASSWORD',
          '-p',
          '127.0.0.1::5432',
          POSTGRES_BASE_IMAGE,
        ],
        {
          env: { ...process.env, POSTGRES_PASSWORD: password },
        }
      );
      assert.equal(run.status, 0, 'source container started');
      const port = docker(['port', container, '5432/tcp']).stdout.trim().split(':').pop();
      assert.match(port, /^\d+$/);
      state.url = `postgresql://postgres:${password}@127.0.0.1:${port}/postgres?sslmode=disable`;
      for (let attempt = 0; attempt < 60; attempt += 1) {
        if (docker(['exec', container, 'pg_isready', '-U', 'postgres']).status === 0) break;
        spawnSync('sleep', ['1']);
      }
      const load = docker(
        [
          'exec',
          '-i',
          container,
          'psql',
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-v',
          'ON_ERROR_STOP=1',
        ],
        {
          input: SCHEMA_SQL,
        }
      );
      assert.equal(load.status, 0, 'fixtures loaded');
    });

    it('the tools image is PostgreSQL 17 for dump and restore alike', () => {
      const version = docker([
        'run',
        '--rm',
        '--entrypoint',
        '/bin/sh',
        TOOLS_IMAGE,
        '-c',
        'pg_dump --version && pg_restore --version',
      ]);
      assert.equal(version.status, 0);
      assert.equal((version.stdout.match(/ 17\./g) ?? []).length, 2, 'both tools report 17.x');
    });

    it('publishes an encrypted copy that decrypts to a dump matching the source', () => {
      // age-keygen runs inside the tools image. The identity stays in the sandbox (0600); only the
      // public recipient is written to the config file.
      const keys = docker([
        'run',
        '--rm',
        '--entrypoint',
        '/bin/sh',
        TOOLS_IMAGE,
        '-c',
        'age-keygen',
      ]);
      const output = `${keys.stdout}${keys.stderr}`;
      const recipient = /^# public key: (age1\S+)$/m.exec(output)?.[1];
      const secret = /^(AGE-SECRET-KEY-\S+)$/m.exec(output)?.[1];
      assert.ok(recipient && secret, 'key pair generated');
      writeFileSync(sandbox.recipientFile, `${recipient}\n`);
      state.identity = path.join(sandbox.root, 'identity.txt');
      writeFileSync(state.identity, `${secret}\n`, { mode: 0o600 });

      const env = {
        PATH: process.env.PATH,
        TMPDIR: sandbox.tmp,
        DATABASE_URL: state.url,
        BACKUP_DIR: sandbox.backupDir,
        BACKUP_STATUS_FILE: sandbox.statusFile,
        BACKUP_ENCRYPT: '1',
        BACKUP_AGE_RECIPIENT_FILE: sandbox.recipientFile,
      };
      const result = spawnSync(process.execPath, [sandbox.cli], { env, encoding: 'utf8' });
      assert.equal(result.status, EXIT.ok, 'run succeeded');
      const visible = `${result.stdout}${result.stderr}${readStatus(sandbox)}`;
      assert.doesNotMatch(visible, new RegExp(password));
      assert.doesNotMatch(visible, /127\.0\.0\.1/);

      const [copy] = listCopies(sandbox.backupDir);
      assert.ok(copy, 'a copy was published');
      const bytes = readFileSync(path.join(sandbox.backupDir, copy));
      assert.equal(bytes.subarray(0, 21).toString('utf8'), 'age-encryption.org/v1');
      assert.equal(
        bytes.includes(Buffer.from('user1@example.invalid')),
        false,
        'stored copy is not plaintext'
      );

      const decrypt = docker([
        'run',
        '--rm',
        '--mount',
        `type=bind,source=${sandbox.backupDir},target=/b,readonly`,
        '--mount',
        `type=bind,source=${state.identity},target=/k,readonly`,
        '--entrypoint',
        '/bin/sh',
        TOOLS_IMAGE,
        '-c',
        `age -d -i /k /b/${copy} > /tmp/restore.custom && pg_restore -l /tmp/restore.custom > /dev/null`,
      ]);
      assert.equal(decrypt.status, 0, 'copy decrypts and reads as a PostgreSQL custom dump');

      const meta = JSON.parse(
        readFileSync(path.join(sandbox.backupDir, 'meta', `${copy}.json`), 'utf8')
      );
      assert.equal(meta.verify, VERIFY_FAMILIES);
      assert.equal(meta.migration, '20261124000000_add_ai_monthly_budgets');
      assert.equal(meta.counts['public."User"'], 50);
      assert.equal(meta.counts['public."Product"'], 7);
      assert.equal(meta.counts['audit.event'], 3, 'a table outside public is counted');
    });

    it('B2 real docker: keeps unencrypted copies until real age -d + pg_restore + --confirm-encrypted-restore, then next encrypted run purges them', async () => {
      const b2Sandbox = makeSandbox();
      try {
        const keys = docker([
          'run',
          '--rm',
          '--entrypoint',
          '/bin/sh',
          TOOLS_IMAGE,
          '-c',
          'age-keygen',
        ]);
        const output = `${keys.stdout}${keys.stderr}`;
        const recipient = /^# public key: (age1\S+)$/m.exec(output)?.[1];
        const secret = /^(AGE-SECRET-KEY-\S+)$/m.exec(output)?.[1];
        assert.ok(recipient && secret, 'key pair generated');
        writeFileSync(b2Sandbox.recipientFile, `${recipient}\n`);
        const identityFile = path.join(b2Sandbox.root, 'identity.txt');
        writeFileSync(identityFile, `${secret}\n`, { mode: 0o600 });

        const plainEnv = {
          PATH: process.env.PATH,
          TMPDIR: b2Sandbox.tmp,
          DATABASE_URL: state.url,
          BACKUP_DIR: b2Sandbox.backupDir,
          BACKUP_STATUS_FILE: b2Sandbox.statusFile,
        };
        const p1 = spawnSync(process.execPath, [b2Sandbox.cli], {
          env: plainEnv,
          encoding: 'utf8',
        });
        assert.equal(p1.status, EXIT.ok, p1.stderr + p1.stdout);
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const p2 = spawnSync(process.execPath, [b2Sandbox.cli], {
          env: plainEnv,
          encoding: 'utf8',
        });
        assert.equal(p2.status, EXIT.ok, p2.stderr + p2.stdout);
        const plainCopies = listCopies(b2Sandbox.backupDir);
        assert.equal(plainCopies.length, 2);

        // First encrypted run keeps both plain copies + 1 encrypted copy (waiting)
        const encEnv = {
          ...plainEnv,
          BACKUP_ENCRYPT: '1',
          BACKUP_AGE_RECIPIENT_FILE: b2Sandbox.recipientFile,
        };
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const e1 = spawnSync(process.execPath, [b2Sandbox.cli], { env: encEnv, encoding: 'utf8' });
        assert.equal(e1.status, EXIT.ok, e1.stderr + e1.stdout);
        assert.match(
          e1.stdout,
          /шифрование включено, открытые копии ждут подтверждения восстановления/
        );
        const afterE1 = listCopies(b2Sandbox.backupDir);
        assert.equal(afterE1.length, 3);
        const firstEnc = afterE1.find((name) => name.endsWith('.dump.age'));
        assert.ok(firstEnc);

        // Real age -d + pg_restore into an ephemeral PostgreSQL 17 cluster inside container
        const restoreCheck = docker([
          'run',
          '--rm',
          '--mount',
          `type=bind,source=${b2Sandbox.backupDir},target=/b,readonly`,
          '--mount',
          `type=bind,source=${identityFile},target=/k,readonly`,
          '--entrypoint',
          '/bin/sh',
          TOOLS_IMAGE,
          '-c',
          `set -eu
           C=$(mktemp -d /tmp/pg.XXXXXX)
           trap 'su-exec postgres pg_ctl -D "$C/data" -m fast stop >/dev/null 2>&1 || true; rm -rf "$C"' EXIT
           mkdir -p "$C/data" "$C/run" "$C/log" && chown -R postgres:postgres "$C"
           su-exec postgres initdb -D "$C/data" -U postgres --auth=trust -E UTF8 > "$C/log/init.log" 2>&1
           su-exec postgres pg_ctl -D "$C/data" -w -l "$C/log/srv.log" -o "-k $C/run -p 5432 -c listen_addresses=''" start >/dev/null
           createdb -h "$C/run" -p 5432 -U postgres restored
           age -d -i /k "/b/${firstEnc}" > "$C/r.dump"
           pg_restore -h "$C/run" -p 5432 -U postgres --no-owner --no-privileges --exit-on-error -d restored "$C/r.dump"
           COUNT=$(psql -h "$C/run" -p 5432 -U postgres -d restored -tAc 'SELECT count(*) FROM public."User"')
           test "$COUNT" = "50"`,
        ]);
        assert.equal(restoreCheck.status, 0, restoreCheck.stderr + restoreCheck.stdout);

        // Wrong key cannot decrypt (demonstrating why operator confirmation is required)
        const otherKeys = docker([
          'run',
          '--rm',
          '--entrypoint',
          '/bin/sh',
          TOOLS_IMAGE,
          '-c',
          'age-keygen',
        ]);
        const wrongSecret = /^(AGE-SECRET-KEY-\S+)$/m.exec(
          `${otherKeys.stdout}${otherKeys.stderr}`
        )?.[1];
        const wrongKeyFile = path.join(b2Sandbox.root, 'wrong-identity.txt');
        writeFileSync(wrongKeyFile, `${wrongSecret}\n`, { mode: 0o600 });
        const wrongDecrypt = docker([
          'run',
          '--rm',
          '--mount',
          `type=bind,source=${b2Sandbox.backupDir},target=/b,readonly`,
          '--mount',
          `type=bind,source=${wrongKeyFile},target=/k,readonly`,
          '--entrypoint',
          '/bin/sh',
          TOOLS_IMAGE,
          '-c',
          `age -d -i /k "/b/${firstEnc}" > /dev/null`,
        ]);
        assert.notEqual(wrongDecrypt.status, 0, 'mismatched identity fails decryption');

        // Explicit confirmation via CLI with snapshot SHA-256 and without DATABASE_URL or age keys
        const firstEncSha = crypto
          .createHash('sha256')
          .update(readFileSync(path.join(b2Sandbox.backupDir, firstEnc)))
          .digest('hex');
        const confirmRes = spawnSync(
          process.execPath,
          [b2Sandbox.cli, '--confirm-encrypted-restore', firstEnc, '--sha256', firstEncSha],
          {
            env: {
              PATH: process.env.PATH,
              BACKUP_DIR: b2Sandbox.backupDir,
              BACKUP_STATUS_FILE: b2Sandbox.statusFile,
            },
            encoding: 'utf8',
          }
        );
        assert.equal(confirmRes.status, EXIT.ok, confirmRes.stderr + confirmRes.stdout);
        assert.equal(listCopies(b2Sandbox.backupDir).length, 3, 'confirmation deletes nothing');

        // Next successful encrypted backup purges plain copies and returns to N=2
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const e2 = spawnSync(process.execPath, [b2Sandbox.cli], { env: encEnv, encoding: 'utf8' });
        assert.equal(e2.status, EXIT.ok, e2.stderr + e2.stdout);
        const finalCopies = listCopies(b2Sandbox.backupDir);
        assert.equal(finalCopies.length, 2);
        assert.ok(finalCopies.every((name) => name.endsWith('.dump.age')));
        for (const p of plainCopies) {
          assert.equal(existsSync(path.join(b2Sandbox.backupDir, p)), false);
        }
      } finally {
        b2Sandbox.cleanup();
      }
    });

    it('AGE-1979 real docker: a listed table may shrink to zero, and its absence is a configuration error', () => {
      const own = makeSandbox({
        retentionTables: [
          {
            table: 'public.import_requests',
            hours: 48,
            spec: 'https://example.invalid/spec.md',
          },
        ],
      });
      const database = 'retention';
      const sql = (text, db = database) => {
        const result = docker(
          ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'],
          { input: text }
        );
        assert.equal(result.status, 0, result.stderr);
      };
      const url = new URL(state.url);
      url.pathname = `/${database}`;
      const env = {
        PATH: process.env.PATH,
        TMPDIR: own.tmp,
        DATABASE_URL: url.href,
        BACKUP_DIR: own.backupDir,
        BACKUP_STATUS_FILE: own.statusFile,
      };
      const run = (...args) =>
        spawnSync(process.execPath, [own.cli, ...args], { env, encoding: 'utf8' });
      const files = () =>
        filesUnder(own.backupDir)
          .filter((file) => !file.endsWith(LOCK_NAME) && !file.endsWith('lock/README.txt'))
          .sort()
          .map((file) => [file, readFileSync(file).toString('base64')]);
      const assertConfigError = (result) => {
        assert.equal(result.status, EXIT.failed, result.stdout + result.stderr);
        assert.match(
          readStatus(own),
          /\tfailed\tсбой: ошибка в списке таблиц со сроком хранения\n$/
        );
      };

      try {
        sql(`CREATE DATABASE ${database}`, 'postgres');
        sql(`
          CREATE TABLE "User" (id serial PRIMARY KEY, email text NOT NULL);
          INSERT INTO "User" (email) SELECT 'user' || g || '@example.invalid' FROM generate_series(1, 10) g;
          CREATE TABLE _prisma_migrations (
            migration_name varchar(255) NOT NULL, finished_at timestamptz, rolled_back_at timestamptz);
          INSERT INTO _prisma_migrations VALUES ('20261101000000_init', now(), NULL);
          ${FAMILY_SQL}`);

        // Before the migration that creates the table.
        assertConfigError(run());
        assert.deepEqual(listCopies(own.backupDir), []);

        sql(`
          CREATE TABLE import_requests (id serial PRIMARY KEY, body text NOT NULL);
          INSERT INTO import_requests (body) SELECT 'synthetic' FROM generate_series(1, 10);`);
        for (const [keep, change] of [
          [10, ''],
          [5, 'DELETE FROM import_requests WHERE id > 5;'],
          [0, 'DELETE FROM import_requests;'],
        ]) {
          if (change) sql(change);
          const result = run();
          assert.equal(result.status, EXIT.ok, result.stdout + result.stderr);
          const name = listCopies(own.backupDir).at(-1);
          assert.ok(result.stdout.includes(name), 'the newest copy is the one just published');
          const meta = JSON.parse(
            readFileSync(path.join(own.backupDir, 'meta', `${name}.json`), 'utf8')
          );
          assert.equal(meta.counts['public.import_requests'], keep);
          assert.equal(meta.counts['public."User"'], 10);
          assert.equal('confirmedRowDrops' in meta, false);
          const listing = docker([
            'run',
            '--rm',
            '--mount',
            `type=bind,source=${own.backupDir},target=/b,readonly`,
            '--entrypoint',
            'pg_restore',
            TOOLS_IMAGE,
            '-l',
            `/b/${name}`,
          ]);
          assert.equal(listing.status, 0, listing.stderr);
          assert.match(listing.stdout, / TABLE public import_requests /);
          assert.match(listing.stdout, / TABLE DATA public import_requests /);
        }

        const before = files();
        sql('DROP TABLE import_requests;');
        assertConfigError(run());
        assertConfigError(run('--allow-row-drop'));
        assert.deepEqual(files(), before, 'the copies are unchanged');
      } finally {
        own.cleanup();
      }
    });

    it('AGE-2111 real docker: a picture that leads to no own photo stops the copy', () => {
      // The list in use: the photos may lose rows, the pictures of the users may not lose a photo.
      const own = makeSandbox({ retentionTables: RETENTION_TABLES });
      const database = 'photos';
      const sql = (text, db = database) => {
        const result = docker(
          ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'],
          { input: text }
        );
        assert.equal(result.status, 0, result.stderr);
      };
      const url = new URL(state.url);
      url.pathname = `/${database}`;
      const env = {
        PATH: process.env.PATH,
        TMPDIR: own.tmp,
        DATABASE_URL: url.href,
        BACKUP_DIR: own.backupDir,
        BACKUP_STATUS_FILE: own.statusFile,
        BACKUP_RETENTION_COUNT: '2',
      };
      const run = (...args) => {
        spawnSync('sleep', ['1.1']); // the name of a copy has the second
        return spawnSync(process.execPath, [own.cli, ...args], { env, encoding: 'utf8' });
      };
      const token = (letter) => letter.repeat(43);
      const image = (end) => `'/api/account/photo/${end}'`;
      // Two people with photos and three without; every case starts from here.
      const reset = `
        DELETE FROM user_avatar_photos;
        UPDATE users SET image = '/avatars/egg.webp';
        UPDATE users SET image = NULL WHERE id = 'e';
        UPDATE users SET image = ${image(token('A'))} WHERE id = 'a';
        UPDATE users SET image = ${image(token('B'))} WHERE id = 'b';
        INSERT INTO user_avatar_photos VALUES ('a', '${token('A')}', '\\x01'), ('b', '${token('B')}', '\\x02');`;
      const accepted = (result) =>
        assert.equal(result.status, EXIT.ok, result.stdout + result.stderr);

      try {
        sql(`CREATE DATABASE ${database}`, 'postgres');
        sql(`
          CREATE TABLE users (id text PRIMARY KEY, image text);
          INSERT INTO users SELECT unnest(ARRAY['a', 'b', 'c', 'd', 'e']);
          CREATE TABLE user_avatar_photos (
            "userId" text PRIMARY KEY REFERENCES users ON DELETE CASCADE,
            token text NOT NULL UNIQUE, bytes bytea NOT NULL);
          CREATE TABLE import_requests (id serial PRIMARY KEY);
          CREATE TABLE _prisma_migrations (
            migration_name varchar(255) NOT NULL, finished_at timestamptz, rolled_back_at timestamptz);
          INSERT INTO _prisma_migrations VALUES ('20261224060000_add_user_avatar_photos', now(), NULL);
          ${FAMILY_SQL}
          ${reset}`);
        accepted(run());
        accepted(run());
        const good = listCopies(own.backupDir).sort();
        assert.equal(good.length, 2);

        for (const [title, change, count, ...args] of [
          ['one row is gone', `DELETE FROM user_avatar_photos WHERE "userId" = 'a'`, 1],
          ['all rows are gone', 'DELETE FROM user_avatar_photos', 2, '--allow-row-drop'],
          [
            'another token',
            `UPDATE user_avatar_photos SET token = '${token('C')}' WHERE "userId" = 'a'`,
            1,
          ],
          [
            'the photo of somebody else',
            `UPDATE users SET image = ${image(token('B'))} WHERE id = 'a'`,
            1,
          ],
          [
            'the row belongs to somebody else',
            `UPDATE user_avatar_photos SET "userId" = 'c' WHERE "userId" = 'a'`,
            1,
          ],
          ['a damaged end', `UPDATE users SET image = left(image, -1) WHERE id = 'a'`, 1],
          ['no end', `UPDATE users SET image = ${image('')} WHERE id = 'a'`, 1],
          [
            'a host before the path',
            `UPDATE users SET image = 'https://h.invalid' || image WHERE id = 'a'`,
            1,
          ],
        ]) {
          sql(`${reset}\n${change};`);
          const result = run(...args);
          assert.equal(result.status, EXIT.failed, `${title}: ${result.stdout}${result.stderr}`);
          assert.equal(result.stdout, `backup: ${MESSAGES.photoReferences} (${count})\n`, title);
          assert.deepEqual(listCopies(own.backupDir).sort(), good, title);
          const visible = `${result.stdout}${result.stderr}${readStatus(own)}`;
          assert.doesNotMatch(visible, /AAAA|BBBB|CCCC|account\/photo/, title);
        }

        // What people do: a character instead of the photo, then the account itself is deleted.
        sql(`${reset}
          DELETE FROM user_avatar_photos WHERE "userId" = 'a';
          UPDATE users SET image = '/avatars/milk.webp' WHERE id = 'a';`);
        accepted(run());
        sql(`DELETE FROM users WHERE id = 'b';`);
        accepted(run());
        const kept = listCopies(own.backupDir);
        assert.equal(kept.filter((name) => good.includes(name)).length, 0, 'the rotation goes on');
        const meta = JSON.parse(
          readFileSync(path.join(own.backupDir, 'meta', `${kept.sort().at(-1)}.json`), 'utf8')
        );
        assert.equal(meta.counts['public.user_avatar_photos'], 0);
      } finally {
        own.cleanup();
      }
    });

    it('AGE-2097 real docker: a lawful end of a family is published, a loss and a damaged mark are not', () => {
      const own = makeSandbox();
      const saved = path.join(own.root, 'saved');
      const psql = (text, db) => {
        const result = docker(
          ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', db, '-v', 'ON_ERROR_STOP=1'],
          { input: text }
        );
        assert.equal(result.status, 0, result.stderr);
      };
      const run = (db, ...args) => {
        spawnSync('sleep', ['1.1']); // the name of a copy has the second
        const url = new URL(state.url);
        url.pathname = `/${db}`;
        const env = {
          PATH: process.env.PATH,
          TMPDIR: own.tmp,
          DATABASE_URL: url.href,
          BACKUP_DIR: own.backupDir,
          BACKUP_STATUS_FILE: own.statusFile,
        };
        return spawnSync(process.execPath, [own.cli, ...args], { env, encoding: 'utf8' });
      };
      const accepted = (result) =>
        assert.equal(result.status, EXIT.ok, result.stdout + result.stderr);
      const newestRecord = () =>
        JSON.parse(
          readFileSync(
            path.join(own.backupDir, 'meta', `${listCopies(own.backupDir).at(-1)}.json`),
            'utf8'
          )
        );
      const states = () =>
        Object.fromEntries(newestRecord().families.entries.map((entry) => [entry.id, entry.state]));

      // A family of one person with a list of two items, an event, a notification and a product.
      const family = (id) => `
        INSERT INTO users (id) VALUES ('u-${id}');
        INSERT INTO families (id, name) VALUES ('${id}', 'invented');
        INSERT INTO family_members ("userId", "familyId") VALUES ('u-${id}', '${id}');
        INSERT INTO family_lists (id, "familyId", name, "authorId", "updatedAt") VALUES ('l-${id}', '${id}', 'invented', 'u-${id}', now());
        INSERT INTO family_items (id, "listId", "productName", "updatedAt") VALUES ('1-${id}', 'l-${id}', 'x', now()), ('2-${id}', 'l-${id}', 'y', now());
        INSERT INTO family_events (id, "familyId", type) VALUES ('e-${id}', '${id}', 'invented');
        INSERT INTO family_notifications (id, "recipientId", "listId", event) VALUES ('n-${id}', 'u-${id}', 'l-${id}', 'published');
        SELECT set_config('clickmoji.family_product_write', '${id}', false);
        INSERT INTO products (id, "familyId") VALUES ('p-${id}', '${id}');
        SELECT set_config('clickmoji.family_product_write', '', false);`;
      const mark = (id, number, reason, columns, values) =>
        `INSERT INTO family_removals (id, "familyId", number, reason, "familyEnded", ${columns}) VALUES ('m-${id}-${number}', '${id}', ${number}, '${reason}', ${values});`;
      // The real trigger and cascades take the rows. Only the mark says that it was allowed.
      const gone = (id) => `DELETE FROM family_members WHERE "familyId" = '${id}';`;
      const ends = (id, number, items = 2) =>
        mark(
          id,
          number,
          'left',
          'members, lists, items, events, notifications, products',
          `true, 1, 1, ${items}, 1, 1, 1`
        ) + gone(id);
      const itemRemoved = (id) =>
        mark(id, 1, 'item_removed', 'items', 'false, 1') +
        `DELETE FROM family_items WHERE id = '1-${id}';`;

      try {
        psql('CREATE DATABASE families', 'postgres');
        psql(
          `CREATE TABLE _prisma_migrations (
             migration_name varchar(255) NOT NULL, finished_at timestamptz, rolled_back_at timestamptz);
           INSERT INTO _prisma_migrations VALUES ('20261224220000_add_family_removals', now(), NULL);
           ${FAMILY_SQL}
           INSERT INTO products (id, "isGlobal") SELECT 'shared' || g, true FROM generate_series(1, 40) g;`,
          'families'
        );
        accepted(run('families')); // the first protected copy
        assert.equal(newestRecord().verify, VERIFY_FAMILIES);
        // One stays, with a mark; one ended before; one is to go.
        psql(
          `${['stays', 'ended', 'goes'].map(family).join('')}
           ${itemRemoved('stays')} ${itemRemoved('ended')}`,
          'families'
        );
        accepted(run('families'));
        psql(ends('ended', 2, 1), 'families');
        accepted(run('families'));
        assert.deepEqual(states(), { ended: 'ended', goes: 'present', stays: 'present' });
        assert.deepEqual(newestRecord().families.entries.find(({ id }) => id === 'stays').rows, {
          families: 1,
          members: 1,
          lists: 1,
          items: 1,
          events: 1,
          notifications: 1,
          products: 1,
        });
        cpSync(own.backupDir, saved, { recursive: true });

        const where = (id, number) => `WHERE "familyId" = '${id}' AND number = ${number}`;
        const damaged = (id, number) => [
          `DELETE FROM family_removals ${where(id, number)};`,
          `UPDATE family_removals SET "createdAt" = "createdAt" + interval '1 millisecond' ${where(id, number)};`,
          `UPDATE family_removals SET id = 'other' ${where(id, number)};`,
        ];
        const history = `${MESSAGES.familyHistory} (семей: 1)`;
        const cases = [
          ['a', ends('goes', 1), null],
          ['b', gone('goes'), /шаг 2.*family_items.*products; семей: 1\)/],
          ['c', gone('goes') + ends('stays', 2, 1), /шаг 2.*; семей: 1\)/],
          ...[...damaged('stays', 1), ...damaged('ended', 1)].map((sql, index) => [
            `g${index}`,
            // Every second one together with a new lawful end of another family.
            sql + (index % 2 ? ends('goes', 1) : ''),
            history,
          ]),
        ];
        for (const [name, change, refusal] of cases) {
          rmSync(own.backupDir, { recursive: true });
          cpSync(saved, own.backupDir, { recursive: true });
          const copy = `families_${name}`;
          psql(`CREATE DATABASE ${copy} TEMPLATE families`, 'postgres');
          psql(change, copy);
          const before = filesUnder(own.backupDir).sort();
          const result = run(copy);
          if (!refusal) {
            accepted(result);
            assert.deepEqual(states(), { ended: 'ended', goes: 'ended', stays: 'present' });
          } else {
            assert.notEqual(result.status, EXIT.ok, name);
            if (typeof refusal === 'string') {
              assert.equal(result.stdout, `backup: ${refusal}\n`, name);
              assert.equal(run(copy, '--allow-row-drop').status, EXIT.failed, name);
            } else {
              assert.match(result.stdout, refusal, name);
            }
            assert.doesNotMatch(`${result.stdout}${result.stderr}`, /goes|stays|ended/, name);
            assert.deepEqual(filesUnder(own.backupDir).sort(), before, `${name}: nothing changed`);
            if (typeof refusal !== 'string') {
              accepted(run(copy, '--allow-row-drop'));
              assert.equal(states().goes, 'accepted', name);
            }
          }
          psql(`DROP DATABASE ${copy}`, 'postgres');
        }
      } finally {
        own.cleanup();
      }
    });

    it('a truncated dump fails the restore check', () => {
      // Its own fixture directory, outside the run's temporary root, removed on every path: the
      // scratch check of the stop test looks only inside that root.
      const work = path.join(sandbox.root, 'corrupt');
      try {
        mkdirSync(work, { recursive: true });
        writeFileSync(path.join(work, 'dump.custom'), 'PGDMP-truncated');
        const result = docker(
          [
            'run',
            '--rm',
            ...['DATABASE_URL', ...LIBPQ_ENV_NAMES].flatMap((name) => ['-e', name]),
            '--mount',
            `type=bind,source=${work},target=/work`,
            '--mount',
            `type=bind,source=${CONTAINER_DIR},target=/opt/backup,readonly`,
            '--entrypoint',
            '/bin/sh',
            TOOLS_IMAGE,
            '/opt/backup/verify.sh',
          ],
          { env: { ...process.env, DATABASE_URL: state.url, ...libpqEnv(state.url) } }
        );
        assert.notEqual(result.status, 0, 'verification of a corrupt dump fails');
        assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(password));
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    });

    it('a stop during the active dump leaves no container, scratch, plaintext, and no copy changed', async () => {
      // Every copy present before the run, including the one the publish test left in this sandbox.
      seedBackups(sandbox.backupDir, 3, { recipientFile: sandbox.recipientFile });
      const old = listCopies(sandbox.backupDir);
      const bytesBefore = old.map((name) =>
        readFileSync(path.join(sandbox.backupDir, name), 'utf8')
      );
      const serverSql = (sql) =>
        docker([
          'exec',
          container,
          'psql',
          '-U',
          'postgres',
          '-d',
          'postgres',
          '-tA',
          '-c',
          sql,
        ]).stdout.trim();

      // Hold the dump phase deterministically, without touching the tool. An access-exclusive lock
      // on the bulk table is taken in a psql session this test controls. pg_dump needs that table
      // and waits for the lock; the wait is observed on the server before the stop is sent, and the
      // session is rolled back only after the run has ended.
      let holder = null;
      let child = null;
      try {
        holder = spawn(
          'docker',
          [
            'exec',
            '-i',
            container,
            'psql',
            '-U',
            'postgres',
            '-d',
            'postgres',
            '-v',
            'ON_ERROR_STOP=1',
          ],
          { stdio: ['pipe', 'pipe', 'pipe'] }
        );
        holder.stdin.on('error', () => {}); // the psql session may close first; its stdin then errors
        holder.stdin.write('BEGIN;\nLOCK TABLE "Bulk" IN ACCESS EXCLUSIVE MODE;\n');
        const held = await waitUntil(
          () =>
            serverSql(
              `SELECT count(*) FROM pg_locks WHERE relation = '"Bulk"'::regclass AND mode = 'AccessExclusiveLock' AND granted`
            ) === '1',
          30_000
        );
        assert.ok(held, 'the test holds the bulk table');

        const env = {
          PATH: process.env.PATH,
          TMPDIR: sandbox.tmp,
          DATABASE_URL: state.url,
          BACKUP_DIR: sandbox.backupDir,
          BACKUP_STATUS_FILE: sandbox.statusFile,
          BACKUP_ENCRYPT: '1',
          BACKUP_AGE_RECIPIENT_FILE: sandbox.recipientFile,
        };
        child = spawn(process.execPath, [sandbox.cli], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        child.stdout.on('data', (chunk) => {
          output += chunk;
        });
        child.stderr.on('data', (chunk) => {
          output += chunk;
        });
        const exited = new Promise((resolve) =>
          child.on('close', (code, signal) => resolve(code ?? `signal:${signal}`))
        );

        const waiting = await waitUntil(
          () =>
            toolContainers('dump')[0] &&
            serverSql(`SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock'`) !==
              '0',
          120_000
        );
        assert.ok(waiting, 'the dump container is running and waiting on the held table');
        const active = toolContainers('dump')[0];
        assert.equal(
          docker(['inspect', '--format', '{{.HostConfig.LogConfig.Type}}', active]).stdout.trim(),
          'none',
          'the active container keeps no daemon log'
        );

        // The container's PID 1 ignores SIGTERM while pg_dump waits, so the stop must not depend on
        // the docker client closing. A bounded wait turns a regression into a failure, not a hang.
        child.kill('SIGTERM');
        const code = await withTimeout(exited, 120_000, 'timeout');
        assert.equal(code, EXIT.interrupted, 'the stopped run ends with the interrupted code');

        assert.deepEqual(toolContainers(), [], 'no tool container survives the stop');
        const scratch = filesUnder(sandbox.tmp).filter((file) => /dump\.(custom|age)$/.test(file));
        assert.deepEqual(scratch, [], 'no plaintext or ciphertext scratch file is left');
        assert.equal(await lockIsFree(sandbox.backupDir), true, 'lock released');
        assert.deepEqual(listCopies(sandbox.backupDir).sort(), [...old].sort(), 'copies unchanged');
        old.forEach((name, i) =>
          assert.equal(readFileSync(path.join(sandbox.backupDir, name), 'utf8'), bytesBefore[i])
        );
        assert.doesNotMatch(`${output}${readStatus(sandbox)}`, new RegExp(password));
        assert.match(readStatus(sandbox), /\tfailed\tсбой: прервано\n$/);
      } finally {
        // Runs on success, assertion failure and timeout alike: nothing started here may outlive it.
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (holder) {
          const holderClosed = new Promise((resolve) => holder.on('close', resolve));
          holder.stdin.end('ROLLBACK;\n');
          if ((await withTimeout(holderClosed, 10_000, 'timeout')) === 'timeout') {
            holder.kill('SIGKILL');
          }
        }
        for (const name of toolContainers()) docker(['rm', '-f', name]);
      }
    });

    it('the cleanup fallback removes a tree the host cannot delete, with its container proven gone', async () => {
      // Written by a container: a subdirectory with plaintext, as a dump step leaves it. Docker Desktop
      // maps container ownership onto the host user, so the host can really delete the tree and the
      // fallback is not reached by itself. The refusal is therefore injected: the host remover refuses
      // the one subdirectory, exactly as a permission failure would, and the real cleanup container
      // must then empty it. Everything else (the container, its proof of absence, the ledger) is real.
      const work = path.join(sandbox.tmp, 'clickmoji-backup-realcleanup');
      mkdirSync(work, { recursive: true, mode: 0o700 });
      const made = docker([
        'run',
        '--rm',
        '--entrypoint',
        '/bin/sh',
        '--mount',
        `type=bind,source=${work},target=/work`,
        TOOLS_IMAGE,
        '-c',
        'mkdir /work/locked && echo PLAINTEXT > /work/locked/dump.custom',
      ]);
      assert.equal(made.status, 0, 'scratch tree with plaintext written by a container');
      const locked = path.join(work, 'locked');
      const refused = [];
      const refusingHostRemove = (target) => {
        if (target === locked) {
          refused.push(target);
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        rmSync(target, { recursive: true, force: true });
      };

      mkdirSync(sandbox.backupDir, { recursive: true, mode: 0o700 });
      const runner = new DockerRunner({ bin: 'docker', containerEnv: {}, env: process.env });
      runner.bindLedger(new Ledger(sandbox.backupDir));
      assert.equal(
        await removeTemp(work, runner, refusingHostRemove),
        true,
        'the fallback removed the tree'
      );
      assert.deepEqual(
        refused,
        [locked],
        'the host removal was refused for the plaintext subdirectory'
      );
      assert.equal(existsSync(work), false, 'directory gone');
      assert.deepEqual(toolContainers('cleanup'), [], 'no cleanup container survives');
      assert.equal(existsSync(path.join(sandbox.backupDir, LEDGER_NAME)), false, 'ledger cleared');
      assert.equal(await runner.settle(), true, 'nothing left under this runner');
    });

    it('removes the source container and the sandbox', () => {
      docker(['rm', '-f', container]);
      assert.notEqual(docker(['inspect', container]).status, 0);
      sandbox.cleanup();
    });
  }
);
