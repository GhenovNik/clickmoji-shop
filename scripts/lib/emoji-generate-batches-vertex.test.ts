// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GoogleAuth } from 'google-auth-library';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGoogleImageGenerator } from '@/lib/services/emoji-image-adapters';
import { GoogleAiLoginError } from '@/lib/services/google-ai-access';
import { onePixelPng } from '@/test/emoji-image-fixtures';
import { run } from '../emoji-generate-batches';

let dir: string;
const batch = 'text-001';
const options = () => ({ execute: true, dir, only: [batch] });
const statePath = () => join(dir, '.emoji-generate-private', `${batch}.json`);
const phase = () => JSON.parse(readFileSync(statePath(), 'utf8')).phase as string;
const generator = () => createGoogleImageGenerator({ mode: 'vertex-adc', project: 'test-project' });
const response = () =>
  Response.json({
    candidates: [
      {
        finishReason: 'STOP',
        content: {
          role: 'model',
          parts: [
            {
              inlineData: {
                mimeType: 'image/png',
                data: onePixelPng(2, [255, 0, 0]).toString('base64'),
              },
            },
          ],
        },
      },
    ],
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'emoji-batches-vertex-test-'));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

it('leaves no pending state or model request when RU login fails', async () => {
  vi.spyOn(GoogleAuth.prototype, 'getAccessToken').mockRejectedValue(new Error('login refused'));
  const model = vi.fn(async () => response());
  vi.stubGlobal('fetch', model);
  await expect(run(options(), generator(), vi.fn())).rejects.toBeInstanceOf(GoogleAiLoginError);
  expect(model).not.toHaveBeenCalled();
  expect(existsSync(statePath())).toBe(false);
  const plan = vi.fn();
  await run({ ...options(), execute: false }, undefined, plan);
  expect(plan).toHaveBeenCalledWith(`${batch}: generate`);
});

it('leaves RU ready when EN login fails and resumes with only EN', async () => {
  const login = vi
    .spyOn(GoogleAuth.prototype, 'getAccessToken')
    .mockResolvedValueOnce('test-ru')
    .mockRejectedValueOnce(new Error('login refused'))
    .mockResolvedValueOnce('test-en');
  const model = vi.fn<typeof fetch>(async () => response());
  vi.stubGlobal('fetch', model);
  await expect(run(options(), generator(), vi.fn())).rejects.toBeInstanceOf(GoogleAiLoginError);
  expect(login).toHaveBeenCalledTimes(2);
  expect(model).toHaveBeenCalledTimes(1);
  expect(phase()).toBe('ru-ready');

  const plan = vi.fn();
  await run({ ...options(), execute: false }, undefined, plan);
  expect(plan).toHaveBeenCalledWith(`${batch}: generate (ru-ready)`);
  expect(plan).toHaveBeenCalledWith(expect.stringContaining('Planned output images: 1;'));
  await run(options(), generator(), vi.fn());
  expect(login).toHaveBeenCalledTimes(3);
  expect(model).toHaveBeenCalledTimes(2);
  const [, en] = model.mock.calls;
  expect(new Headers(en[1]?.headers).get('authorization')).toBe('Bearer test-en');
  expect(
    JSON.parse(String(en[1]?.body)).contents.map(({ role }: { role: string }) => role)
  ).toEqual(['user', 'model', 'user']);
  expect(phase()).toBe('done');
});

it('marks RU pending before the model request and blocks on a model error', async () => {
  const login = vi
    .spyOn(GoogleAuth.prototype, 'getAccessToken')
    .mockResolvedValue('test-access-token');
  const model = vi.fn(async () => {
    expect(phase()).toBe('ru-pending');
    return Response.json({ error: { code: 403, status: 'PERMISSION_DENIED' } }, { status: 403 });
  });
  vi.stubGlobal('fetch', model);
  await expect(run(options(), generator(), vi.fn())).rejects.toMatchObject({ status: 403 });
  expect(phase()).toBe('ru-pending');
  const plan = vi.fn();
  await run({ ...options(), execute: false }, undefined, plan);
  expect(plan).toHaveBeenCalledWith(`${batch}: blocked-state (ru-pending)`);
  await expect(run(options(), generator(), vi.fn())).rejects.toThrow('Blocked batch');
  expect(login).toHaveBeenCalledTimes(1);
  expect(model).toHaveBeenCalledTimes(1);
});
