// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { applyHostBackfill } from './uploadthing-host-backfill';

type Answer = () => Response;
const picture: Answer = () => new Response(null, { headers: { 'Content-Type': 'image/webp' } });
const status =
  (code: number): Answer =>
  () =>
    new Response(null, { status: code });
const noAnswer: Answer = () => {
  throw new TypeError('network');
};

// `Moved` is where a redirect leads; it always answers 404, so only the first hop differs.
const hosts = (current: Answer, legacy: Answer) => async (url: Parameters<typeof fetch>[0]) => {
  if (String(url).endsWith('/Moved')) return new Response(null, { status: 404 });
  return String(url).startsWith('https://utfs.io/') ? legacy() : current();
};
const moved =
  (origin: string): Answer =>
  () =>
    new Response(null, { status: 302, headers: { Location: `${origin}/f/Moved` } });
const movedNew = moved('https://3kv5vvupx6.ufs.sh');
const movedOld = moved('https://utfs.io');

it.each([
  ['404, old host still has it', hosts(status(404), picture)],
  ['410, old host still has it', hosts(status(410), picture)],
  ['404, old host does not answer', hosts(status(404), noAnswer)],
  ['404, old host answers 500', hosts(status(404), status(500))],
  ['404, old host redirects to a deleted file', hosts(status(404), movedOld)],
  ['redirect to a deleted file, old host 404', hosts(movedNew, status(404))],
  ['redirects to a deleted file on both hosts', hosts(movedNew, movedOld)],
  ['500, old host 404', hosts(status(500), status(404))],
  [
    'timeout',
    async () => {
      throw new DOMException('timeout', 'TimeoutError');
    },
  ],
  ['not an image', async () => new Response(null, { headers: { 'Content-Type': 'text/html' } })],
  [
    'not 200',
    async () => new Response(null, { status: 204, headers: { 'Content-Type': 'image/png' } }),
  ],
] as const)('refuses %s before any database write or backup', async (_, response) => {
  const db = { $transaction: vi.fn() };
  const head = vi.fn(response);
  const dir = mkdtempSync(join(tmpdir(), 'host-test-'));
  const file = join(dir, 'before.json');
  try {
    const plan = {
      changes: [
        {
          table: 'products',
          column: 'imageUrl',
          id: 'p',
          locale: null,
          old: 'https://utfs.io/f/K',
        },
      ],
      collisions: [],
      blocked: [],
      activeKeys: [],
    };
    await expect(applyHostBackfill(db, plan, file, head)).rejects.toThrow(/HEAD/);
    expect(head).toHaveBeenCalledWith(
      'https://3kv5vvupx6.ufs.sh/f/K',
      expect.objectContaining({
        method: 'HEAD',
        signal: expect.any(AbortSignal),
        redirect: 'manual',
      })
    );
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

it.each([
  [404, 404],
  [404, 410],
  [410, 404],
  [410, 410],
])('writes a picture deleted on both hosts (%i and %i) and names its key', async (now, before) => {
  const db = { $transaction: vi.fn() };
  const dir = mkdtempSync(join(tmpdir(), 'host-test-'));
  try {
    const plan = {
      changes: [
        {
          table: 'products',
          column: 'imageUrl',
          id: 'p',
          locale: null,
          old: 'https://utfs.io/f/K',
        },
      ],
      collisions: [],
      blocked: [],
      activeKeys: [],
    };
    const head = hosts(status(now), status(before));
    expect(await applyHostBackfill(db, plan, join(dir, 'before.json'), head)).toEqual({
      gone: ['K'],
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
