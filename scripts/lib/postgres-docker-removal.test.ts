// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  let volumes = false;
  for (const arg of argv.slice(command + 1)) {
    if (arg === '--') break;
    // Docker takes the last value of a repeated flag.
    const flag = /^(?:--volumes|-f*v[fv]*)(?:=(.*))?$/.exec(arg);
    if (flag) volumes = flag[1] === undefined || /^(?:1|t|true)$/i.test(flag[1]);
  }
  return !volumes;
}

// Words of one simple shell command, without quotes; a separator ends the command, a comment is dropped.
// An escaped line break joins the lines, so it can stand inside a word.
const SHELL =
  /((?:[^\s'"\\;|&#]|\\(?:\r?\n|.)|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|(?<=[^\s;|&])#)+)|([;|&\n])|#.*/g;
const unquoted = (word: string) =>
  word.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\(\r?\n|.)/g, (_, single, double, escaped) =>
    double === undefined
      ? (single ?? escaped.replace(/^\r?\n$/, ''))
      : double.replace(/\\(?:\r?\n|(["\\$`]))/g, (_: string, kept = '') => kept)
  );
const isDocker = (program: string) => /(?:^|\/)docker$/.test(program);

function violations(file: string, text: string) {
  const failures: string[] = [];
  function shell(script: string, line: number) {
    let words: string[] = [];
    let start = line;
    const finish = () => {
      if (words[0] === 'exec') words.shift();
      if (words.length && isDocker(words[0]) && missingVolumes(words.slice(1)))
        failures.push(`${file}:${start}`);
      words = [];
    };
    for (const [token, word, separator] of script.matchAll(SHELL)) {
      if (word && !/^(?:\\\r?\n)+$/.test(word)) {
        if (!words.length) start = line;
        words.push(unquoted(word));
      } else if (separator) {
        finish();
      }
      line += token.split('\n').length - 1;
    }
    finish();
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
    // spawn('rm', ['rm']) names its program, and that program is not Docker.
    const program =
      ts.isArrayLiteralExpression(node) && ts.isCallExpression(node.parent)
        ? node.parent.arguments[0]
        : undefined;
    const foreign =
      program !== undefined && ts.isStringLiteralLike(program) && !isDocker(program.text);
    if (
      (ts.isArrayLiteralExpression(node) && !membership && !foreign) ||
      (ts.isCallExpression(node) && /docker$/i.test(node.expression.getText(source)))
    ) {
      const args = ts.isArrayLiteralExpression(node) ? node.elements : node.arguments;
      const argv = args.map((arg) => (ts.isStringLiteralLike(arg) ? arg.text : ''));
      if (missingVolumes(argv)) failures.push(`${file}:${line()}`);
    } else if (ts.isStringLiteralLike(node)) {
      shell(node.text, line());
    } else if (ts.isTemplateExpression(node)) {
      shell(node.getText(source).slice(1, -1), line());
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return failures;
}

// The one path from the files on disk to the verdict: no cheaper filter in front of the parser.
function scan(root: string) {
  const files = globSync('{scripts,src}/**/*.{ts,tsx,js,jsx,mjs,cjs,sh}', { cwd: root });
  const failures = files
    .filter((file) => file !== 'scripts/lib/postgres-docker-removal.test.ts') // its own bad examples
    .flatMap((file) => violations(file, readFileSync(join(root, file), 'utf8')));
  return { files, failures: failures.sort() };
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
    `execSync('docker "rm" -f "id"');`,
    `execSync("docker 'container' 'rm' '-f' '--volumes' id");`,
    `execFileSync('rm', ['rm']);`,
    `execFileSync('/usr/bin/docker', ['rm', id]);`,
    `docker('rm', '-v', '--volumes=false', id);`,
    `docker('rm', '--volumes=false', '-fv', id);`,
    `execSync('docker rm "a;b" -v # note');`,
    `execSync('docker rm id # -v');`,
    String.raw`execSync('docker \\rm id; docker rm \\-v id');`,
    `execSync('/usr/local/bin/docker rm id; /usr/local/bin/docker rm -v id; ./not-docker rm id');`,
  ];
  expect(violations('case.ts', code.join('\n'))).toEqual([
    'case.ts:2',
    'case.ts:3',
    'case.ts:4',
    'case.ts:5',
    'case.ts:11',
    'case.ts:14',
    'case.ts:15',
    'case.ts:18',
    'case.ts:19',
    'case.ts:20',
  ]);
  const script = `# don't\ndocker rm "-v" id\ndocker \\\n  "rm" 'id'\nrm rm\ndocker rm id; docker rm -v id`;
  expect(violations('case.sh', script)).toEqual(['case.sh:3', 'case.sh:6']);
  const escaped = String.raw`docker \rm id
docker rm \-v id
docker "\rm" id
docker rm "\-v" id
/opt/bin/docker rm id
/opt/bin/docker rm -v id
/bin/rm rm`;
  // Inside double quotes a backslash before an ordinary letter stays in the word.
  expect(violations('case.sh', escaped)).toEqual(['case.sh:1', 'case.sh:4', 'case.sh:5']);
});

it('finds every static form in a file of its own, on the path the real check takes', () => {
  const root = mkdtempSync(join(tmpdir(), 'docker-removal-'));
  const forms: Record<string, [bad: string, good: string]> = {
    'plain.sh': ['docker rm id', 'docker rm -v id'],
    'quoted.sh': [`'docker' rm id`, `'docker' rm -v id`],
    'path.sh': ['"/usr/bin/docker" rm id', '"/usr/bin/docker" rm -v id'],
    'joined-command.sh': ['docker r\\\nm id', 'docker r\\\nm -v id'],
    'joined-program.sh': ['doc\\\nker rm id', 'doc\\\nker rm "--vol\\\numes" id'],
    'joined-words.sh': ['docker \\\n  rm \\\n  id', 'docker \\\n  rm \\\n  -v id'],
    'single.sh': [`docker rm '-\\\nv' id`, `docker rm '-v' id`],
    'string.ts': [`execSync("'docker' rm id");`, `execSync("'docker' rm -v id");`],
    'template.ts': ['execSync(`"docker" rm ${id}`);', 'execSync(`"docker" rm -v ${id}`);'],
    'argv.ts': [`spawn("docker", ["rm", id]);`, `spawn("docker", ["rm", "-v", id]);`],
  };
  try {
    for (const name of ['scripts/bad', 'src/good'])
      mkdirSync(join(root, name), { recursive: true });
    for (const [name, [bad, good]] of Object.entries(forms)) {
      writeFileSync(join(root, 'scripts/bad', name), bad);
      writeFileSync(join(root, 'src/good', name), good);
    }
    expect(scan(root).failures).toEqual(
      Object.keys(forms)
        .map((name) => `scripts/bad/${name}:1`)
        .sort()
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('checks Docker removals in scripts and src', { timeout: 60_000 }, () => {
  const { files, failures } = scan('.');
  expect(files).toContain('scripts/backup/ownership.mjs');
  expect(files).toContain('scripts/test-account-delete-postgres.ts');
  expect(files.some((file) => file.startsWith('src/'))).toBe(true);
  expect(failures, 'docker rm without -v or --volumes').toEqual([]);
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
