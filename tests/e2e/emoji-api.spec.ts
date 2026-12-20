import { test, expect } from '@playwright/test';

test.describe('Emoji API', () => {
  test('GET /api/emoji/search without query returns 400', async ({ request }) => {
    const response = await request.get('/api/emoji/search');
    expect(response.status()).toBe(400);
  });

  for (const [locale, label] of [
    ['ru', 'морковь'],
    ['en', 'carrot'],
  ]) {
    test(`GET /api/emoji/search finds an English query (${locale})`, async ({ request }) => {
      const response = await request.get('/api/emoji/search?q=carrot', {
        headers: { 'accept-language': locale },
      });
      expect(response.ok()).toBeTruthy();

      const data = await response.json();
      expect(data.query).toBe('carrot');
      expect(data.results[0]).toMatchObject({ emoji: '🥕', label });
      expect(data.count).toBe(data.results.length);
    });
  }

  test('POST /api/emoji/generate returns 401 when unauthenticated', async ({ request }) => {
    const response = await request.post('/api/emoji/generate', {
      data: { productName: 'Test Product' },
    });
    expect(response.status()).toBe(401);
  });
});
