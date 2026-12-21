import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

function read(relativePath: string) {
  return readFileSync(path.join(process.cwd(), relativePath), 'utf8');
}

describe('documentation contract', () => {
  it('lists every exported route method once in the API reference', () => {
    const root = path.join(process.cwd(), 'src/app/api');
    const handlers = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => path.basename(file) === 'route.ts')
      .flatMap((file) => {
        const route = path
          .dirname(file)
          .split(path.sep)
          .join('/')
          .replace(/\[(\w+)\]/g, ':$1');
        const source = readFileSync(path.join(root, file), 'utf8');
        const methods = source.matchAll(
          /^export (?:async function|function|const) (GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/gm
        );
        return Array.from(methods, ([, verb]) => `${verb} /api/${route}`);
      });
    const sections = read('docs/api.md').matchAll(/^### `([A-Z|]+) (\/api\/[^\s`]+)`/gm);
    const documented = Array.from(sections, ([, methods, route]) =>
      methods.split('|').map((verb) => `${verb} ${route}`)
    ).flat();
    expect(documented.sort()).toEqual(handlers.sort());
  });

  it('documents current AI route auth and service boundaries', () => {
    const api = read('docs/api.md');
    const architecture = read('docs/architecture.md');

    expect(api).toMatch(/POST \/api\/products\/smart-create`[\s\S]*Auth: signed in/);
    expect(api).toContain('does not self-call `/api/emoji/generate` or `/api/emoji/upload`');
    expect(api).toMatch(/POST \/api\/emoji\/generate`[\s\S]*Auth: admin/);
    expect(api).toMatch(/POST \/api\/emoji\/upload`[\s\S]*Auth: admin/);
    expect(architecture).not.toContain('AI routes do not yet have dedicated rate limits');
    expect(architecture).toContain('AI automation is routed through service modules');
  });

  it('keeps internal task identifiers out of public roadmap documentation', () => {
    const roadmap = read('docs/roadmap.md');

    expect(roadmap).not.toMatch(/AGE-\d+/);
    expect(roadmap).not.toContain('Linear');
    expect(roadmap).toContain('English-first localization');
  });
});
