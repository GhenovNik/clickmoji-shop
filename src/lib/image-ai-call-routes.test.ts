// @vitest-environment node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const files = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src'], {
  encoding: 'utf8',
})
  .stdout.split('\n')
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file) && existsSync(file));

/**
 * The routes that can call `door`. A top-level declaration that names something that can call it can
 * call it too. Names are compared without their file, so it can only find too many, never too few.
 */
function routesTo(door: string) {
  const parts = files.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split(/^(?=(?:export )?(?:default )?(?:async )?(?:function|const|let|class) )/m)
      .slice(1)
      .map((text) => ({
        file,
        name: /^(?:export )?(?:default )?(?:async )?(?:function|const|let|class) (\w+)/.exec(
          text
        )?.[1],
        words: new Set(text.match(/\w+/g)),
      }))
  );
  const isRoute = (file: string) => /^src\/app\/.*\/route\.ts$/.test(file);
  const callers = new Set([door]);
  const routes = new Set<string>();
  for (const caller of callers)
    for (const { file, name, words } of parts) {
      if (!words.has(caller)) continue;
      if (isRoute(file)) routes.add(file);
      else if (name) callers.add(name);
    }
  return [...routes].sort();
}

describe('the longest time of a picture call', () => {
  it('every route that can reach the door ends within 60 seconds', () => {
    const routes = routesTo('runImageAiCall');
    expect(routes).toEqual([
      'src/app/api/admin/products/pending-emoji/route.ts',
      'src/app/api/emoji/generate/route.ts',
      'src/app/api/family/products/picture/route.ts',
      'src/app/api/personal-emoji/route.ts',
    ]);
    for (const route of routes)
      expect(readFileSync(route, 'utf8'), route).toMatch(/^export const maxDuration = 60;$/m);
  });
});

// Up to 12 starts of bash and node in one test.
describe('docs/ops.md: the limit read right before open', { timeout: 30_000 }, () => {
  const parts = readFileSync('docs/ops.md', 'utf8').split('```sh\n# picture call function limit\n');
  let bin: string;
  beforeAll(() => {
    bin = mkdtempSync(path.join(tmpdir(), 'function-limit-'));
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  const deployment = (rest: object = {}) =>
    JSON.stringify({ projectId: 'prj_1', readyState: 'READY', target: 'production', ...rest });
  const project = (functionDefaultTimeout?: unknown) =>
    JSON.stringify({ defaultResourceConfig: { functionDefaultTimeout } });
  /** The command of the text on invented answers of `vercel`; undefined is a failed request. */
  function ask(its: string | undefined, settings: string | undefined) {
    const answer = (text?: string) => (text === undefined ? 'exit 1' : `cat <<'END'\n${text}\nEND`);
    writeFileSync(
      path.join(bin, 'vercel'),
      `#!/bin/sh\ncase "$*" in\n*/v13/deployments/clickmoji-shop.vercel.app*) ${answer(its)}\n;;\n*/v9/projects/prj_1*) ${answer(settings)}\n;;\n*) exit 1 ;;\nesac\n`,
      { mode: 0o755 }
    );
    const { status, stdout } = spawnSync('/bin/bash', ['-c', parts[1].split('\n```')[0]], {
      env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, NODE_ENV: 'test' },
      encoding: 'utf8',
    });
    return `${status} ${stdout.trim()}`;
  }

  it('says yes below 15 minutes and no from 15 minutes on', () => {
    expect(parts).toHaveLength(2);
    expect(ask(deployment(), project(300))).toBe(
      '0 YES: a function runs for at most 300 seconds, less than 15 minutes'
    );
    expect(ask(deployment({ functions: null }), project(899))).toMatch(/^0 YES: .* 899 /);
    expect(ask(deployment(), project(900))).toMatch(/^1 NO: .* 900 seconds.*do not open$/);
    expect(ask(deployment(), project(901))).toMatch(/^1 NO: /);
  });

  it('counts the own limit of a function', () => {
    const functions = (maxDuration?: unknown) =>
      deployment({ functions: { 'a.ts': { maxDuration } } });
    expect(ask(functions(800), project(300))).toMatch(/^0 YES: .* 800 /);
    expect(ask(functions(900), project(300))).toMatch(/^1 NO: .* 900 /);
    expect(ask(functions(), project(300))).toMatch(/^0 YES: .* 300 /);
    expect(ask(functions('max'), project(300))).toMatch(/^1 NO: /);
  });

  it('says no for whatever it cannot read', () => {
    for (const [its, settings] of [
      [undefined, project(300)],
      [deployment(), undefined],
      ['<html>', project(300)],
      [deployment(), '<html>'],
      ['{}', project(300)],
      [deployment(), '{}'],
      [deployment(), project()],
      [deployment(), project(null)],
      [deployment(), project(0)],
      [deployment(), project('300')],
      [deployment({ readyState: 'ERROR' }), project(300)],
      [deployment({ target: null }), project(300)],
    ])
      expect(ask(its, settings), `${its} ${settings}`).toMatch(/^1 NO: .*do not open$/);
  });
});
