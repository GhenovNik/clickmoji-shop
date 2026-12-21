// @vitest-environment node
import { readFileSync } from 'node:fs';
import { parse, populate } from 'dotenv';
import { describe, expect, it } from 'vitest';

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as {
  packages: Record<string, { version?: string }>;
};

describe('supported AI and environment SDK major versions', () => {
  it.each([
    ['@google/genai', 3],
    ['dotenv', 18],
  ])('%s resolves to supported major %i', (name, major) => {
    expect(lock.packages[`node_modules/${name}`]?.version).toMatch(new RegExp(`^${major}\\.`));
  });
});

describe('dotenv configuration contract', () => {
  it('parses quoted values and preserves an existing environment value by default', () => {
    const parsed = parse('URL="https://example.test/#fragment"\nMESSAGE="hello world"\n');
    const env = { URL: 'existing' };
    populate(env, parsed);
    expect(env).toEqual({ URL: 'existing', MESSAGE: 'hello world' });
  });
});
