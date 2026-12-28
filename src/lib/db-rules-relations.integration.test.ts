// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { catalog, people, ruleDatabase } from '@/test/db-rules';

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('personal data and catalog', () => {
  const { sql, rows, refuses, other } = ruleDatabase(`${people}${catalog}
    UPDATE products SET "isGlobal"=false,"createdById"='a';
    UPDATE product_variants SET "createdById"='a';
    INSERT INTO lists (id,name,"userId","updatedAt") VALUES ('l','List','b',now()), ('spare','Spare','b',now());
    INSERT INTO items (id,"listId","productId","variantId",note,"updatedAt") VALUES ('i','l','p','v','two',now());
    INSERT INTO list_histories (id,"listName","listId","userId") VALUES ('h','List','l','b');
    INSERT INTO list_history_items (id,"historyId","productId","variantId","productName","productEmoji","categoryName","addedAt")
      VALUES ('hi','h','p','v','Apple','','Fruit',now());
    INSERT INTO favorites (id,"userId","productId","updatedAt") VALUES ('star','b','p',now());
    INSERT INTO variant_favorites (id,"userId","variantId","updatedAt") VALUES ('red','b','v',now());
    INSERT INTO ai_usage_counters ("userId","windowStart") VALUES ('a','2026-01-01'),('a','2026-01-02'),('b','2026-01-01');
    INSERT INTO funnel_events (id,type,"userId") VALUES ('event','VISIT','a');
    INSERT INTO import_requests ("userId","requestId",fingerprint,"expiresAt") VALUES ('a','req','fp',now());
    INSERT INTO own_product_saves ("userId","savedAt") VALUES ('a','{}');
    INSERT INTO user_avatar_photos ("userId",token,bytes,"updatedAt") VALUES ('a','avatar','x',now());
    INSERT INTO personal_emojis (token,"userId","productId",bytes) VALUES ('picture','a','p','x');
    INSERT INTO personal_emoji_drafts ("userId",token,name,source,bytes,"expiresAt") VALUES ('a','draft','Apple','text','x',now());`);

  async function empty(...tables: string[]) {
    for (const table of tables) expect(await rows(`SELECT 1 FROM ${table}`), table).toEqual([]);
  }
  async function snapshot(productId: string | null) {
    expect(
      await rows(`SELECT id,"productName","productId","variantId" FROM list_history_items`)
    ).toEqual([{ id: 'hi', productName: 'Apple', productId, variantId: null }]);
  }
  it.each(['products', 'categories'])(
    'deleting %s removes live rows but not history',
    async (table) => {
      await sql(`DELETE FROM ${table}`);
      await empty(
        'products',
        'product_variants',
        'items',
        'favorites',
        'variant_favorites',
        'personal_emojis'
      );
      await snapshot(null);
    }
  );
  it('removes a list with its items but drops the snapshot only with its history', async () => {
    await sql(`DELETE FROM lists WHERE id='l'`);
    await empty('items');
    expect(await rows('SELECT id,"listId" FROM list_histories')).toEqual([
      { id: 'h', listId: null },
    ]);
    expect(await rows('SELECT id FROM list_history_items')).toEqual([{ id: 'hi' }]);
    await sql('DELETE FROM list_histories');
    await empty('list_history_items');
  });
  it('deletes only the list owner’s lists, history and both kinds of stars', async () => {
    await sql(`DELETE FROM users WHERE id='b'`);
    await empty('lists', 'list_histories', 'favorites', 'variant_favorites');
    expect(await rows('SELECT id FROM product_variants')).toEqual([{ id: 'v' }]);
  });
  it.each(['owner', 'variant'])(
    'losing the %s never publishes a private variant or loses the item',
    async (target) => {
      const owner = target === 'owner';
      await sql(owner ? `DELETE FROM users WHERE id='a'` : `DELETE FROM product_variants`);
      await empty('product_variants', 'variant_favorites');
      expect(await rows(`SELECT id,"createdById" FROM products`)).toEqual([
        { id: 'p', createdById: owner ? null : 'a' },
      ]);
      expect(await rows(`SELECT id,"variantId",note FROM items`)).toEqual([
        { id: 'i', variantId: null, note: 'two' },
      ]);
      await snapshot('p');
    }
  );
  it('leaves no personal data or quota windows of the deleted account', async () => {
    await sql(`DELETE FROM users WHERE id='a'`);
    await empty(
      'funnel_events',
      'import_requests',
      'own_product_saves',
      'user_avatar_photos',
      'personal_emojis',
      'personal_emoji_drafts'
    );
    expect(await rows('SELECT "userId" FROM ai_usage_counters')).toEqual([{ userId: 'b' }]);
  });

  it.each(['password_reset_tokens', 'email_verification_tokens'])(
    'does not share a token between emails in %s',
    async (table) => {
      const insert = `INSERT INTO ${table} (id,email,token,"expiresAt") VALUES ($1,$2,'same',now())`;
      await sql(insert, ['one', 'a@example.test']);
      await refuses(insert, '23505', ['two', 'b@example.test']);
    }
  );
  it.each([
    ['email', `UPDATE users SET email='a@example.test' WHERE id='b'`],
    ['Google subject', `UPDATE users SET "googleSubject"='same'`],
    [
      'avatar token',
      `INSERT INTO user_avatar_photos ("userId",token,bytes,"updatedAt") VALUES ('b','avatar','y',now())`,
    ],
    [
      'avatar owner',
      `INSERT INTO user_avatar_photos ("userId",token,bytes,"updatedAt") VALUES ('a','other','y',now())`,
    ],
    [
      'draft token',
      `INSERT INTO personal_emoji_drafts ("userId",token,name,source,bytes,"expiresAt") VALUES ('b','draft','Apple','photo','x',now())`,
    ],
    [
      'saved product',
      `INSERT INTO personal_emojis (token,"userId","productId",bytes) VALUES ('other','a','p','x')`,
    ],
    [
      'category name',
      `INSERT INTO categories (id,name,"nameEn",emoji,"order","updatedAt") VALUES ('c2','Fruit','Other','',2,now())`,
    ],
    [
      'category order',
      `INSERT INTO categories (id,name,"nameEn",emoji,"order","updatedAt") VALUES ('c2','Other','Other','',1,now())`,
    ],
  ])('rejects a duplicate %s', async (_, statement) => {
    await refuses(statement, '23505');
  });

  it.each([
    [
      'active list',
      `UPDATE lists SET "isActive"=true WHERE id='l'`,
      `UPDATE lists SET "isActive"=true WHERE id='spare'`,
    ],
    [
      'product star',
      `INSERT INTO favorites (id,"userId","productId","updatedAt") VALUES ('one','a','p',now())`,
      `INSERT INTO favorites (id,"userId","productId","updatedAt") VALUES ('two','a','p',now())`,
    ],
    [
      'variant star',
      `INSERT INTO variant_favorites (id,"userId","variantId","updatedAt") VALUES ('one','a','v',now())`,
      `INSERT INTO variant_favorites (id,"userId","variantId","updatedAt") VALUES ('two','a','v',now())`,
    ],
  ])('serializes competing writers of the same %s', async (_, first, second) => {
    await other(first);
    await sql(`SET LOCAL lock_timeout='250ms'`);
    await refuses(second, '55P03');
    await other('ROLLBACK');
    await sql(first);
    await refuses(second, '23505');
  });

  it.each([
    ['user_avatar_photos', 153600],
    ['personal_emojis', 307200],
    ['personal_emoji_drafts', 307200],
  ] as const)('bounds the bytes in %s', async (table, max) => {
    const update = `UPDATE ${table} SET bytes=repeat('x',$1)::bytea`;
    for (const n of [1, max]) expect((await sql(update, [n])).rowCount).toBe(1);
    for (const n of [0, max + 1]) await refuses(update, '23514', [n]);
  });
  it('requires a supported draft source', async () => {
    await refuses(`UPDATE personal_emoji_drafts SET source='other'`);
  });

  it('orders removal records and permits only one family ending', async () => {
    const add = `INSERT INTO family_removals (id,"familyId",number,reason,"familyEnded",members) VALUES ($1,'f',$2,'left',$3,1)`;
    await sql(add, ['first', 1, true]);
    await refuses(add, '23505', ['next', 1, false]);
    await refuses(add, '23505', ['end', 2, true]);
  });
  it.each(['number=0', `reason='other'`, 'items=-1', 'members=0'])(
    'refuses an invalid removal: %s',
    async (change) => {
      await sql(
        `INSERT INTO family_removals (id,"familyId",number,reason,"familyEnded",members) VALUES ('first','f',1,'left',false,1)`
      );
      await refuses(`UPDATE family_removals SET ${change}`);
    }
  );
});
