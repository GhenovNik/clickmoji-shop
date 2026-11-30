// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { main, parseFlags } from '../catalog-inventory';

// AGE-1465 review (catalog-inventory): a mistaken DATABASE_URL in argv must not be echoed, and
// --concurrency has a hard ceiling. Both checks run before the database is opened.
const SECRET_URL = new URL('postgres://db.example.internal:5432/clickmoji');
SECRET_URL.username = 'fixture-user';
SECRET_URL.password = 's3cret-pass';

describe('catalog-inventory argv', () => {
  it('does not echo a positional argument that carries credentials', () => {
    let message = '';
    try {
      parseFlags([SECRET_URL.href]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/position 1/);
    expect(message).not.toContain('s3cret-pass');
    expect(message).not.toContain('postgres://');
  });

  it('refuses a concurrency above the ceiling before anything opens', async () => {
    await expect(
      main(['--concurrency', '1000', '--out', '/nonexistent/export.json'])
    ).rejects.toThrow(/at most 16/);
  });

  it('accepts the ceiling itself', () => {
    expect(parseFlags(['--concurrency', '16'])).toEqual({ '--concurrency': '16' });
  });
});
