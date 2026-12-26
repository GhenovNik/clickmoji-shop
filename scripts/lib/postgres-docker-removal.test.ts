// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { DockerRunner } from '../backup/docker.mjs';
import {
  listNamedArgs,
  listOwnedArgs,
  ownerArgs,
  ownerNumber,
  readOwnerArgs,
} from '../backup/ownership.mjs';

// --rm on run/create does not cover an explicit removal, including recovery by the next run.
function missingVolumes(argv: string[]) {
  const command = argv[0] === 'container' ? 1 : 0;
  if (argv[command] !== 'rm') return false;
  for (const arg of argv.slice(command + 1)) {
    if (arg === '--') break;
    if (arg === '--volumes' || arg === '--volumes=true' || /^-[fv]*v[fv]*$/.test(arg)) return false;
  }
  return true;
}

function violations(file: string, text: string) {
  const failures: string[] = [];
  function shell(script: string, line: number) {
    for (const row of script.replace(/\\\r?\n/g, ' ').split('\n')) {
      for (const command of row.replace(/\s+#.*$/, '').split(/[;|&]/)) {
        const match = /^\s*(?:exec\s+)?docker\s+(.+)$/.exec(command);
        if (match && missingVolumes(match[1].split(/\s+/))) failures.push(`${file}:${line}`);
      }
      line += 1;
    }
  }
  if (file.endsWith('.sh')) {
    shell(text, 1);
    return failures;
  }

  // Inspect argv literals (including the backup builder) and variadic docker calls. Comments,
  // unrelated flags in another call and dynamic argument expressions cannot supply the flag.
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node) {
    const line = () => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    // A command membership check in a dispatcher is not an argv passed to Docker.
    const membership =
      ts.isArrayLiteralExpression(node) &&
      ts.isPropertyAccessExpression(node.parent) &&
      node.parent.name.text === 'includes';
    if (
      (ts.isArrayLiteralExpression(node) && !membership) ||
      (ts.isCallExpression(node) && /docker$/i.test(node.expression.getText(source)))
    ) {
      const args = ts.isArrayLiteralExpression(node) ? node.elements : node.arguments;
      const argv = args.map((arg) => (ts.isStringLiteralLike(arg) ? arg.text : ''));
      if (missingVolumes(argv)) failures.push(`${file}:${line()}`);
    } else if (ts.isStringLiteralLike(node) && node.text.includes('docker')) {
      shell(node.text, line());
    } else if (ts.isTemplateExpression(node)) {
      shell(node.getText(source).slice(1, -1), line());
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return failures;
}

it('checks each removal independently of comments, auto-removal and other commands', () => {
  const code = [
    `docker('run', '--rm', image);`,
    `docker('rm', '--force', name); // -v`,
    `const removeArgs = (id) => ['rm', '-f', id];`,
    `spawn('docker', ['container', 'rm', id]);`,
    `execSync('docker rm -f id && docker rm -v other');`,
    `docker(['rm', '-f', '-v', id]);`,
    `docker('rm', '--force', '--volumes', name);`,
    `docker(['container', 'rm', '-fv', id]);`,
    `execFileSync('rm', ['-f', file]);`,
    `['rm', 'start', 'inspect'].includes(command);`,
  ];
  expect(violations('case.ts', code.join('\n'))).toEqual([
    'case.ts:2',
    'case.ts:3',
    'case.ts:4',
    'case.ts:5',
  ]);
});

it('checks Docker removals in scripts and src', { timeout: 30_000 }, () => {
  const files = globSync('{scripts,src}/**/*.{ts,tsx,js,jsx,mjs,cjs,sh}');
  expect(files).toContain('scripts/backup/ownership.mjs');
  expect(files).toContain('scripts/test-account-delete-postgres.ts');
  expect(files.some((file) => file.startsWith('src/'))).toBe(true);
  const failures = files.flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    return /['"`]rm['"`]|\bdocker\s/.test(text) ? violations(file, text) : [];
  });
  expect(failures.sort(), 'docker rm without -v or --volumes').toEqual([]);
});

it('removes a pending container with its volume on the next run and checks again', async () => {
  const state = mkdtempSync(join(tmpdir(), 'docker-recovery-'));
  const log = join(state, 'argv.jsonl');
  const name = 'clickmoji-backup-dump-interrupted';
  const number = ownerNumber();
  const bin = resolve('scripts/backup/test/fake-docker.mjs');
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: process.env.PATH,
    FAKE_DOCKER_STATE: state,
    FAKE_DOCKER_LOG: log,
  };
  try {
    const create = ['create', ...ownerArgs(number), '--rm', '--name', name, 'postgres'];
    const id = execFileSync(bin, create, { env, encoding: 'utf8' }).trim();
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    const next = new DockerRunner({ bin, env, containerEnv: {} });
    expect(await next.reconcileRecorded({ name, state: 'pending', number })).toBe(true);
    const calls = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).argv);
    expect(calls).toEqual([
      create,
      listOwnedArgs(number),
      readOwnerArgs(id),
      ['rm', '-f', '-v', id],
      listOwnedArgs(number),
      listNamedArgs(name),
    ]);
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
