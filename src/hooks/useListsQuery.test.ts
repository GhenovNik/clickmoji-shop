import { afterEach, expect, it, vi } from 'vitest';
import { fetchListsAPI, resolveActiveListId } from './useListsQuery';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('reads the winning list once after a legacy init response', async () => {
  const lists = [{ id: 'winner', isActive: true, _count: { items: 0 } }];
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(Response.json({ message: 'Lists already exist' }))
    .mockResolvedValueOnce(Response.json(lists));
  vi.stubGlobal('fetch', fetch);
  const result = await fetchListsAPI();
  expect(resolveActiveListId(result, null)).toBe('winner');
  expect(result).toEqual(lists);
  expect(fetch.mock.calls).toEqual([
    ['/api/lists'],
    ['/api/lists/init', { method: 'POST' }],
    ['/api/lists'],
  ]);
});
