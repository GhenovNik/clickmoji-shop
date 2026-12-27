// @vitest-environment node
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { url } from '@/test/family-harness';

const TOKEN = 'a'.repeat(43);
const IMAGE = `/api/personal-emoji/${TOKEN}`;
const root = process.cwd();

// AC-10 and AC-11 of AGE-2098: the tools of the catalogue and a product with a personal picture. They
// work in a local target that this file makes, so the PostgreSQL 17 tools must be in PATH.
describe.skipIf(!url)('the tools of the catalogue', { timeout: 60_000 }, () => {
  it('AC-10 neither remove, replace, read in nor deduplicate a product with a personal picture', async () => {
    const work = mkdtempSync(join(tmpdir(), 'age-2098-'));
    let target = '';
    const script = async (file: string, args: string[], cwd = root) => {
      const env = {
        ...process.env,
        TSX_TSCONFIG_PATH: join(root, 'tsconfig.json'),
        ...(target && { CLICKMOJI_LOCAL_TARGET: target }),
      };
      const run = promisify(execFile)(
        join(root, 'node_modules/.bin/tsx'),
        [join(root, 'scripts', file), ...args],
        { cwd, env }
      );
      return run.then(
        ({ stdout, stderr }) => ({ status: 0, output: stdout + stderr }),
        (error: { stdout: string; stderr: string }) => ({
          status: 1,
          output: error.stdout + error.stderr,
        })
      );
    };
    try {
      const made = (await script('db-target.ts', ['init'])).output.trim();
      expect(made, 'PostgreSQL 17 tools must be in PATH').toMatch(/^cm-local-[a-zA-Z0-9]{6}$/);
      // Only now is it the name of a target that the program has made, and may be removed.
      target = made;
      const migrations = join(root, 'prisma/migrations');
      const seed = join(work, 'seed.sql');
      writeFileSync(
        seed,
        `${readdirSync(migrations, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map(({ name }) => readFileSync(join(migrations, name, 'migration.sql'), 'utf8'))
          .join('\n')}
        INSERT INTO users (id, email, "updatedAt") VALUES ('anna', 'anna@example.test', now());
        INSERT INTO categories (id, name, "nameEn", emoji, "order", "updatedAt")
          VALUES ('fruit', 'Фрукты', 'Fruit', '', 1, now());
        INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "createdAt", "updatedAt")
          VALUES ('pear', 'Груша', 'Pear', '', 'fruit', '2020-01-01', now());
        INSERT INTO products (id, name, "nameEn", emoji, "categoryId", "isGlobal", "createdById", "imageUrl", "updatedAt")
          VALUES ('mine', 'Груша', 'Pear', '', 'fruit', false, 'anna', '${IMAGE}', now());
        INSERT INTO personal_emojis (token, "userId", "productId", bytes)
          VALUES ('${TOKEN}', 'anna', 'mine', 'x');`
      );
      const psql = (...args: string[]) =>
        script('db-target.ts', ['psql', '-qAt', '-v', 'ON_ERROR_STOP=1', ...args]);
      const seeded = await psql('-f', seed);
      expect(seeded.status, seeded.output).toBe(0);
      const rows = async (where = '') =>
        (await psql('-c', `SELECT to_jsonb(p) FROM products p ${where} ORDER BY id`)).output;
      const mine = await rows(`WHERE id = 'mine'`);
      expect(mine).toContain(IMAGE);

      const product = (id: string, imageUrl: string | null) => ({
        id,
        name: 'Морковь',
        nameEn: 'Carrot',
        emoji: '',
        isCustom: false,
        imageUrl,
        imageTextLocale: null,
        localizedImages: null,
        imageUrlEn: null,
        isGlobal: true,
        createdById: null,
      });
      const replace = (...products: object[]) => {
        const category = {
          id: 'veg',
          name: 'Овощи',
          nameEn: 'Vegetables',
          emoji: '',
          order: 1,
          isCustom: false,
          imageUrl: null,
          products,
        };
        writeFileSync(join(work, 'neon-export.json'), JSON.stringify({ categories: [category] }));
        return script('db-transfer.ts', ['import-to-local'], work);
      };
      const before = await rows();
      const withAddress = await replace(product('carrot', IMAGE));
      expect(withAddress.output).toContain('has the address of a personal picture');
      expect(withAddress.output).not.toContain(TOKEN);
      const overwriting = await replace(product('mine', null));
      expect(overwriting.output).toContain('would overwrite a product with a personal picture');
      expect([withAddress.status, overwriting.status]).toEqual([1, 1]);
      expect(await rows()).toBe(before);

      const replaced = await replace(product('carrot', null));
      expect(replaced.output).toContain('Catalogue replacement completed');
      expect(await rows(`WHERE id = 'mine'`)).toBe(mine);
      expect(await rows(`WHERE id = 'pear'`)).toBe('');
      expect((await psql('-c', 'SELECT token FROM personal_emojis')).output.trim()).toBe(TOKEN);
    } finally {
      rmSync(work, { recursive: true, force: true });
      if (target) rmSync(join('/tmp', target), { recursive: true, force: true });
    }
  });
});
