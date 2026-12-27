// @vitest-environment node
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { applyHostBackfill } from './uploadthing-host-backfill';

it.each([
  ['404', async () => new Response(null, { status: 404 })],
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
