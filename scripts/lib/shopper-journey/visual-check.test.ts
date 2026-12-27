// @vitest-environment node
import { execFileSync, spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkResult } from './check.mjs';
import { gitEnvironment } from './options.mjs';
import { PHASES, snapshotName, STEPS, VISUAL_CHECK } from './plan.mjs';
import { delay } from './processes.mjs';
import {
  describePictures,
  describeVisualCheck,
  fillTemplate,
  orderPictures,
  readFrameTimes,
} from './visual-check.mjs';

const root = process.cwd();
const template = readFileSync(join(root, VISUAL_CHECK.template), 'utf8');
/** Step number N ends at 2N seconds. */
const steps = STEPS.map((name, index) => ({
  name,
  snapshot: snapshotName(name),
  video: { from: index * 2, to: index * 2 + 2 },
}));
const frames = (...times: number[]) =>
  times.map((at, index) => ({ file: `${String(index + 1).padStart(6, '0')}.png`, at }));

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'journey-visual-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe('the pictures', () => {
  it('are in the order of time, and a snapshot closes its step', () => {
    const pictures = orderPictures(frames(0.17, 2, 2.03, 7, 12.5), steps);
    expect(pictures.map(({ name, file }) => `${name} ${file}`)).toEqual([
      '01.png 000001.png',
      '02.png 000002.png',
      '03.png 1-register.png',
      '04.png 000003.png',
      '05.png 2-list.png',
      '06.png 3-products.png',
      '07.png 000004.png',
      '08.png 4-shop.png',
      '09.png 5-complete.png',
      '10.png 6-history.png',
      '11.png 000005.png',
    ]);
    // One range begins where the one before ended; the last frame came after the last step.
    expect(describePictures(pictures)).toMatchObject({
      count: '11',
      frames: expect.stringMatching(/^- 1: 0\.17 s\n- 2: 2\.00 s\n- 3: 2\.00 s\n- 4: 2\.03 s\n/),
      register: '1–3',
      list: '4–5',
      products: '6–6',
      shop: '7–8',
      complete: '9–9',
      history: '10–10',
    });
  });

  it('keep their order as file names when there are more than 99', () => {
    const many = orderPictures(frames(...Array.from({ length: 94 }, (_, at) => at / 10)), steps);
    const names = many.map(({ name }) => name);
    expect([names[0], names.at(-1)]).toEqual(['001.png', '100.png']);
    expect([...names].sort()).toEqual(names);
  });

  it('need all snapshots in the order of the steps', () => {
    expect(() => orderPictures([], steps.slice(1))).toThrow(/order of the steps/);
    const swapped = steps.with(0, { ...steps[0], video: { from: 0, to: 5 } });
    expect(() => orderPictures([], swapped)).toThrow(/order of the steps/);
  });

  it('get their times from the output of ffmpeg', () => {
    const sample = readFileSync(
      join(root, 'scripts/lib/shopper-journey/testdata/ffmpeg-scene-frames.txt'),
      'utf8'
    );
    expect(readFrameTimes(sample)).toEqual([0.166667, 0.233333, 1.366667, 2.666667]);
    expect(readFrameTimes('')).toEqual([]);
    expect(() => readFrameTimes('frame:0    pts:1    pts_time:NOPTS')).toThrow(/unreadable/);
    expect(() => readFrameTimes('frame:1    pts:1    pts_time:0.1')).toThrow(/unreadable/);
  });
});

describe('the task', () => {
  const values = () => ({
    ...describePictures(orderPictures(frames(1), steps)),
    'screen-map': 'a map with $& and {{braces}}',
  });

  it('has a place for every value and a value for every place', () => {
    const text = fillTemplate(template, values());
    expect(text).toContain('The 7 attached pictures');
    expect(text).toContain('- Frames 1–2: registration.');
    expect(text).toContain('- Frames 7–7: the history.');
    // An inserted document is text, not a template.
    expect(text.endsWith('a map with $& and {{braces}}\n')).toBe(true);
    expect(text.replace('{{braces}}', '')).not.toMatch(/\{\{|\}\}/);
  });

  it('is an error with an unknown, a missing or a damaged placeholder', () => {
    expect(() => fillTemplate(`${template}{{pay}}`, values())).toThrow(/unknown \{\{pay\}\}/);
    expect(() => fillTemplate(template.replace('{{shop}}', '1'), values())).toThrow(
      /no place for shop/
    );
    for (const damage of ['{{ shop }}', '{{shop', 'shop}}'])
      expect(() => fillTemplate(`${template}${damage}`, values())).toThrow(/damaged/);
  });
});

describe('a whole run', () => {
  // The real run in a process of its own. The tools and the programs of the commit are stand-ins;
  // ffmpeg can break or hang after its first picture.
  const moduleUrl = (name: string) =>
    JSON.stringify(pathToFileURL(join(root, `scripts/lib/shopper-journey/${name}.mjs`)).href);
  const COMMIT = {
    'package.json': '{}',
    'node_modules/prisma/build/index.js': '',
    'tests/shopper-journey/seed.mjs': `
      import { writeFileSync } from 'node:fs';
      import { markCategoryId } from ${moduleUrl('catalogue')};
      writeFileSync('category', markCategoryId(process.argv[2]));`,
    'node_modules/next/dist/bin/next': `
      const { readFileSync } = require('node:fs');
      const id = readFileSync('category', 'utf8');
      require('node:http')
        .createServer((request, response) =>
          response.end(request.url === '/api/categories' ? JSON.stringify([{ id }]) : 'manifest'))
        .listen(Number(process.argv.at(-1)), '127.0.0.1', () => console.log('Ready in 1ms'));`,
    'node_modules/@playwright/test/cli.js': `
      const { writeFileSync } = require('node:fs');
      const { out, breakStep } = JSON.parse(process.env.SHOPPER_JOURNEY);
      const start = 1_000_000;
      const events = [{ type: 'frame', file: '000001.jpg', at: start }];
      let at = start;
      for (const { name, snapshot } of ${JSON.stringify(steps)}) {
        const status = name === breakStep ? 'failed' : 'passed';
        events.push({ type: 'step', step: name, status: 'started', at });
        at += 2000;
        writeFileSync(out + '/' + snapshot, 'snapshot');
        events.push({ type: 'step', step: name, status, snapshot, at });
        if (status === 'failed') { process.exitCode = 1; break; }
      }
      events.push({ type: 'end', at });
      if (!breakStep) events.push({ type: 'database', status: 'passed', at });
      writeFileSync(out + '/events.jsonl', events.map((event) => JSON.stringify(event) + '\\n').join(''));`,
  };
  const TOOLS = {
    npm: `
      const { mkdirSync, writeFileSync } = require('node:fs');
      if (process.argv[2] === 'run') {
        mkdirSync('.next/static/b', { recursive: true });
        writeFileSync('.next/BUILD_ID', 'b');
        writeFileSync('.next/static/b/_buildManifest.js', 'manifest');
      }`,
    ffprobe: `
      const video = { codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', width: 2, height: 2 };
      console.log(JSON.stringify({ streams: [video], format: { duration: process.env.SECONDS } }));`,
    ffmpeg: `
      const { appendFileSync, writeFileSync } = require('node:fs');
      const { basename } = require('node:path');
      const file = process.argv.at(-1);
      const input = basename(process.argv[process.argv.indexOf('-i') + 1]);
      const box = (type) => Buffer.from([0, 0, 0, 8, ...Buffer.from(type)]);
      if (file.endsWith('.mp4')) writeFileSync(file, Buffer.concat(['ftyp', 'moov', 'mdat'].map(box)));
      else if (file.endsWith('%06d.png')) {
        for (const [index, time] of [0.5, 2, 3.25].entries()) {
          appendFileSync('times.txt', 'frame:' + index + '    pts:1    pts_time:' + time + '\\n');
          writeFileSync(file.replace('%06d', String(index + 1).padStart(6, '0')), 'frame ' + time);
          if (FAULT === 'fail') { console.error('no space left'); process.exit(1); }
          if (FAULT === 'hang') {
            writeFileSync(BASE + '/hanging', String(process.pid));
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
          }
        }
      } else if (file !== '-') writeFileSync(file, 'small ' + input);`,
  };

  /**
   * ENOSPC for the files of the result, inside the process of the run: `full(path, size, used)` says
   * when. Such a write is cut off, as on a real volume. What matches `broken` can also neither be
   * removed nor read.
   */
  const withoutSpace = (full: string, broken: RegExp) => `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const { writeFileSync, copyFileSync, rmSync, readFileSync } = fs;
    const results = ${JSON.stringify(join(base, 'results'))};
    const used = () => fs.readdirSync(results, { recursive: true })
      .map((name) => fs.statSync(results + '/' + name))
      .reduce((sum, found) => sum + (found.isFile() ? found.size : 0), 0);
    const full = ${full};
    const guard = (path, bytes, write) => {
      if (!String(path).startsWith(results) || !full(path, bytes.length, used())) return write();
      writeFileSync(path, bytes.subarray(0, bytes.length / 2));
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    };
    fs.writeFileSync = (path, data, options) =>
      guard(path, Buffer.from(data), () => writeFileSync(path, data, options));
    fs.copyFileSync = (from, to) =>
      guard(to, readFileSync(from), () => copyFileSync(from, to));
    const refuse = (path) => {
      if (${broken}.test(path)) throw new Error('EIO: i/o error');
    };
    fs.rmSync = (path, options) => (refuse(path), rmSync(path, options));
    fs.readFileSync = (path, options) => (refuse(path), readFileSync(path, options));
    syncBuiltinESMExports();`;

  const start = (
    fault: '' | 'fail' | 'hang' = '',
    breakStep: string | null = null,
    full = '',
    broken = /^$/,
    loss = ''
  ) => {
    const repo = join(base, 'repo');
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], {
        env: gitEnvironment(),
        encoding: 'utf8',
      }).trim();
    for (const name of ['repo', 'tmp', 'results']) mkdirSync(join(base, name));
    git('init', '-q');
    for (const [name, text] of Object.entries(COMMIT)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
    mkdirSync(join(repo, 'docs'));
    for (const name of [VISUAL_CHECK.template, VISUAL_CHECK.map])
      copyFileSync(join(root, name), join(repo, name));
    git('add', '.');
    git('commit', '-qm', 'first');
    // Both documents have to come from the commit.
    for (const name of [VISUAL_CHECK.template, VISUAL_CHECK.map])
      writeFileSync(join(repo, name), 'uncommitted');

    const tool = (name: string, script: string) => {
      writeFileSync(join(base, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return join(base, name);
    };
    const nodeTool = (name: string, text: string) => {
      const constants = `const FAULT = '${fault}', BASE = ${JSON.stringify(base)};`;
      writeFileSync(join(base, `${name}.cjs`), constants + text);
      return tool(name, `SECONDS=12 exec '${process.execPath}' '${base}/${name}.cjs' "$@"`);
    };
    const input = {
      options: { breakStep, cold: true, limits: PHASES },
      commit: { root: repo, sha: git('rev-parse', 'HEAD') },
      output: join(base, 'results/new'),
      temporary: join(base, 'tmp'),
      tools: {
        ...{ node: process.execPath, git: 'git', tar: 'tar', path: process.env.PATH, versions: {} },
        browsers: base,
        initdb: tool('initdb', 'mkdir "${1#--pgdata=}"'),
        postgres: tool(
          'postgres',
          'echo "database system is ready to accept connections"; exec sleep 60'
        ),
        psql: tool('psql', 'echo "$TMPDIR/../postgres"'),
        ...Object.fromEntries(
          Object.entries(TOOLS).map(([name, text]) => [name, nodeTool(name, text)])
        ),
      },
    };
    const code = `${full && withoutSpace(full, broken)}
      import { Cancelled, runJourney } from ${moduleUrl('run')};
      const cancelled = { signal: null };
      cancelled.promise = new Promise((_, reject) => process.once('SIGTERM', () => {
        cancelled.signal = 'SIGTERM';
        reject(new Cancelled());
      }));
      cancelled.promise.catch(() => {});
      import { parseOptions, Refusal } from ${moduleUrl('options')};
      import disk from 'node:fs';
      import { syncBuiltinESMExports as sync } from 'node:module';
      const input = ${JSON.stringify(input)};
      const loss = ${JSON.stringify(loss)};
      let lost = false;
      const device = path => {
        if (lost && loss === 'video') throw new Error('volume gone');
        return path === '/Volumes' ? 1 : lost && loss !== 'root' ? 3 : 2;
      };
      if (loss) {
        // The logical CLI path selects the policy; all physical writes stay in this fixture.
        const guide = loss !== 'video';
        if (guide) disk.mkdirSync(input.output);
        const args = guide ? ['--output', '/Volumes/980proData/devdisk/tmp/shots-AGE-2024-abc123'] : [];
        input.options = parseOptions(['--cold', ...args], { device });
        const rename = disk.renameSync;
        disk.renameSync = (from, to) => {
          rename(from, to);
          if (loss === 'publish' && from.endsWith('result.md.next')) lost = true;
        };
        sync();
      }
      const say = line => {
        if (loss === 'root' && line.startsWith('video: passed')) {
          disk.renameSync(input.output, input.output + '-gone');
          lost = true;
        } else if (loss && line.startsWith(loss + ': passed')) lost = true;
      };
      const result = await runJourney({ ...input, cancelled, say })
        .catch((error) => ({ error: error.message, refused: error instanceof Refusal, lost }));
      console.log('RESULT ' + JSON.stringify(result));
      process.exit(0);`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    const ended = new Promise<string>((resolve) => child.once('close', () => resolve(output)));
    return {
      child,
      check: () => checkResult({ output: input.output, sha: input.commit.sha }),
      result: async () => JSON.parse(/RESULT (.*)/.exec(await ended)![1]),
    };
  };
  const EVIDENCE = [...STEPS.map(snapshotName), 'journey.mp4', 'result.json', 'result.md'];
  const facts = (directory: string) =>
    JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8'));

  it.each(['video', 'root', 'visual-check', 'publish'])(
    'refuses lost storage without publishing: %s',
    async (loss) => {
      const run = start('', null, '', /^$/, loss);
      expect(await run.result()).toMatchObject({
        lost: true,
        refused: true,
        error: expect.stringMatching(/980 Pro/),
      });
      expect(run.check().problem).not.toBeNull();
      const files = readdirSync(join(base, 'results'), { recursive: true, encoding: 'utf8' });
      if (loss === 'video') expect(files).toEqual([]);
      if (loss === 'root') expect(files).toEqual(['new-gone']);
      if (loss === 'visual-check')
        expect(files.some((name) => name.endsWith('result.json'))).toBe(false);
      if (loss === 'publish') expect(files.some((name) => name.endsWith('.partial'))).toBe(true);
      expect(readdirSync(join(base, 'tmp'))).toEqual([]);
    },
    60_000
  );

  it('that passed holds the frames and the filled task of the commit', async () => {
    const run = start();
    const { directory, failure, visualCheck } = await run.result();
    expect(failure).toBeNull();
    expect(run.check().problem).toBeNull();
    expect(readdirSync(directory).sort()).toEqual([...EVIDENCE, 'visual-check'].sort());
    const read = (name: string) => readFileSync(join(directory, 'visual-check', name), 'utf8');
    const names = readdirSync(join(directory, 'visual-check')).sort();
    expect(names.pop()).toBe('prompt.md');
    expect(names.map((name) => `${name} ${read(name)}`)).toEqual([
      '01.png frame 0.5',
      '02.png frame 2',
      '03.png small 1-register.png',
      '04.png frame 3.25',
      '05.png small 2-list.png',
      '06.png small 3-products.png',
      '07.png small 4-shop.png',
      '08.png small 5-complete.png',
      '09.png small 6-history.png',
    ]);
    const prompt = read('prompt.md');
    expect(prompt).toContain('The 9 attached pictures');
    expect(prompt).toContain('- 3: 2.00 s\n- 4: 3.25 s\n- 5: 4.00 s\n');
    expect(prompt).toContain('- Frames 4–5: the list.');
    expect(prompt.endsWith(readFileSync(join(root, VISUAL_CHECK.map), 'utf8'))).toBe(true);
    expect(visualCheck).toMatchObject({ status: 'made', pictures: 9 });
    expect(readFileSync(join(directory, 'result.md'), 'utf8')).toContain(
      '- Visual check: 9 frames'
    );
    expect(facts(directory).phases.map(({ name }: { name: string }) => name)).toEqual(
      Object.keys(PHASES)
    );
    expect(facts(directory)).not.toHaveProperty('visualCheck');
    expect(readdirSync(join(base, 'tmp'))).toEqual([]);
  }, 60_000);

  it('stays green when the frames fail after the first one, and says why', async () => {
    const run = start('fail');
    const { directory, outcome, visualCheck } = await run.result();
    expect(outcome).toBe('passed');
    expect(run.check().problem).toBeNull();
    const reason = 'frames ended with exit code 1 (no space left)';
    expect(visualCheck).toEqual({ status: 'failed', reason });
    expect(readFileSync(join(directory, 'result.md'), 'utf8')).toContain(
      `- Visual check: not made: ${reason}\n`
    );
    expect(readdirSync(directory).sort()).toEqual([...EVIDENCE].sort());
    expect(facts(directory).phases).toHaveLength(Object.keys(PHASES).length);
    expect(readdirSync(join(base, 'tmp'))).toEqual([]);
  }, 60_000);

  const expectOnlyMandatory = async (run: ReturnType<typeof start>) => {
    const { directory, outcome, visualCheck } = await run.result();
    expect(outcome).toBe('passed');
    expect(run.check().problem).toBeNull();
    expect(visualCheck).toEqual({ status: 'failed', reason: 'ENOSPC: no space left on device' });
    expect(readdirSync(directory).sort()).toEqual([...EVIDENCE].sort());
    const report = readFileSync(join(directory, 'result.md'), 'utf8');
    expect(report).toMatch(/\nLeft behind: nothing\n$/);
    return report;
  };

  it('keeps its result when there is no space for the frames beside it', async () => {
    const { directory } = await start().result();
    const both = readdirSync(directory, { recursive: true, encoding: 'utf8' })
      .map((name) => statSync(join(directory, name)))
      .reduce((sum, found) => sum + (found.isFile() ? found.size : 0), 0);
    for (const name of ['repo', 'tmp', 'results']) rmSync(join(base, name), { recursive: true });
    // All of the frames would fit, but not beside both reports.
    const run = start('', null, `(path, size, used) => used + size > ${both - 1000}`);
    expect(await expectOnlyMandatory(run)).toContain(
      '- Visual check: not made: ENOSPC: no space left on device\n'
    );
  }, 60_000);

  it('keeps the first report when there is no space for the second one', async () => {
    const run = start('', null, String.raw`(path) => /02\.png$|result\.md\.next$/.test(path)`);
    expect(await expectOnlyMandatory(run)).not.toContain('Visual check');
  }, 60_000);

  it.each([
    {
      name: 'a frame cannot be written and the directory not removed',
      full: String.raw`(path) => /visual-check\/02\.png$/.test(path)`,
      broken: /\.partial\/visual-check$/,
      reason: 'not made: ENOSPC: no space left on device',
      rest: ['visual-check'],
    },
    {
      name: 'the second report cannot be written and its file not removed',
      full: String.raw`(path) => /result\.md\.next$/.test(path)`,
      broken: /result\.md\.next$/,
      reason:
        '9 frames and prompt.md in visual-check/; not in result.md: ENOSPC: no space left on device',
      rest: ['result.md.next', 'visual-check'],
    },
    {
      name: 'ffmpeg fails and its log cannot be read',
      fault: 'fail' as const,
      full: '() => false',
      broken: /visual-check-frames\.log$/,
      reason: 'not made: frames ended with exit code 1',
      rest: [],
    },
  ])(
    'keeps its result when $name',
    async ({ fault, full, broken, reason, rest }) => {
      const run = start(fault, null, full, broken);
      const result = await run.result();
      expect(result).toMatchObject({ outcome: 'passed', failure: null });
      expect(run.check().problem).toBeNull();
      expect(describeVisualCheck(result.visualCheck)).toBe(reason);
      expect(readdirSync(result.directory).sort()).toEqual([...EVIDENCE, ...rest].sort());
      for (const step of STEPS)
        expect(readFileSync(join(result.directory, snapshotName(step)), 'utf8')).toBe('snapshot');
      expect(readFileSync(join(result.directory, 'journey.mp4'))).toHaveLength(24);
      expect(readFileSync(join(result.directory, 'result.md'), 'utf8')).toMatch(
        /\nLeft behind: nothing\n$/
      );
      expect(readdirSync(join(base, 'tmp'))).toEqual([]);
    },
    60_000
  );

  it('leaves nothing when it is cancelled after the first frame', async () => {
    const run = start('hang');
    for (let round = 0; round < 600 && !existsSync(join(base, 'hanging')); round++) await delay(50);
    const pid = Number(readFileSync(join(base, 'hanging'), 'utf8'));
    expect(() => process.kill(pid, 0)).not.toThrow();
    run.child.kill('SIGTERM');
    expect(await run.result()).toBeNull();
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    expect(readdirSync(join(base, 'tmp'))).toEqual([]);
    expect(readdirSync(join(base, 'results'))).toEqual([]);
  }, 60_000);

  it('that failed has no such directory', async () => {
    const { directory, failure, visualCheck } = await start('', 'history').result();
    expect(failure).toMatchObject({ step: 'history' });
    expect(visualCheck).toBeNull();
    expect(existsSync(join(directory, 'visual-check'))).toBe(false);
    expect(readFileSync(join(directory, 'result.md'), 'utf8')).not.toContain('Visual check');
  }, 60_000);
});
