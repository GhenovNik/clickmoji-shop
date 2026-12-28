// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { catalog, people, ruleDatabase } from '@/test/db-rules';

const fields = ['imageUrl', 'imageUrlEn', 'localizedImages'];
const targets = [
  {
    table: 'products',
    columns: fields,
    names: 'name,"nameEn",emoji,"categoryId","updatedAt"',
    values: `'Pear','Pear','','c',now()`,
  },
  {
    table: 'product_variants',
    columns: fields,
    names: 'name,"nameEn",emoji,"productId","updatedAt"',
    values: `'Green','Green','','p',now()`,
  },
  {
    table: 'list_history_items',
    columns: ['productImageUrl', 'productImageUrlEn', 'localizedImages'],
    names: '"historyId","productName","productEmoji","categoryName","addedAt"',
    values: `'h','Pear','','Fruit',now()`,
  },
  {
    table: 'categories',
    columns: ['imageUrl'],
    names: 'name,"nameEn",emoji,"order","updatedAt"',
    values: `'Nuts','Nuts','',2,now()`,
  },
  {
    table: 'emoji_library_items',
    columns: ['imageUrl'],
    names: 'name,source,"updatedAt"',
    values: `'Pear','batch',now()`,
  },
];

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('stored image integrity', () => {
  const { sql, rows, other, refuses } = ruleDatabase(`${people}${catalog}
    INSERT INTO list_histories (id,"listName","userId") VALUES ('h','List','a');
    UPDATE products SET "imageUrl"='https://utfs.io/f/seed';
    INSERT INTO stored_image_files (key,state) VALUES ('wait','pending'),('gone','deleted');`);

  it.each(targets.flatMap((t) => t.columns.map((column) => ({ ...t, column }))))(
    'protects $table column $column on insert, update and deletion scan',
    async ({ table, column, names, values }) => {
      const insert = `INSERT INTO ${table} (id,${names},"${column}") VALUES ('new',${values},$1)`;
      const change = `UPDATE ${table} SET "${column}"=$1 WHERE id='new'`;
      const picture = (key: string) => {
        const url = `https://utfs.io/f/${key}`;
        return [column === 'localizedImages' ? JSON.stringify({ en: url }) : url];
      };
      for (const key of ['wait', 'gone']) await refuses(insert, '23514', picture(key));
      await sql(insert, picture('live'));
      for (const key of ['wait', 'gone']) await refuses(change, '23514', picture(key));
      expect(await rows(`SELECT stored_image_named_keys(ARRAY['live']) AS key`)).toEqual([
        { key: 'live' },
      ]);
      expect(await rows(`SELECT stored_image_named_keys(ARRAY['liv']) AS key`)).toEqual([]);
    }
  );

  it.each([
    'https://utfs.io/f/%67one',
    'https://utfs.io/f/go\tne',
    'https://utfs.io/f/gone?x=1#abc',
    'https://3KV5VVUPX6.ufs.sh/f/gone',
    'https://utfs.io:443/f/gone',
  ])('recognizes a removed file at %s', async (url) => {
    await refuses(`UPDATE products SET "imageUrl"=$1`, '23514', [url]);
  });
  it('reports an opaque nested path without exposing an unknown dictionary key', async () => {
    await sql(
      `UPDATE products SET "localizedImages"='{"unknown":"https://utfs.io/f/nested/gone"}'`
    );
    expect(await rows('SELECT * FROM stored_image_opaque_references()')).toEqual([
      { source_table: 'products', row_id: 'p', column_name: 'localizedImages.unrecognized' },
    ]);
  });
  it('waits for a deletion claim only when adding a new reference', async () => {
    await sql(`SET LOCAL lock_timeout='250ms'`);
    await other(`SELECT FROM stored_image_files WHERE key='' FOR UPDATE`);
    await sql(`UPDATE products SET "imageUrl"="imageUrl"`);
    await sql(`UPDATE products SET "imageUrl"=NULL`);
    await refuses(`UPDATE products SET "imageUrl"='https://utfs.io/f/new'`, '55P03');
  });
  it.each(targets)(
    'serializes $table with a concurrent deletion claim',
    async ({ table, columns, names, values }) => {
      await other(`SELECT FROM stored_image_files WHERE key='' FOR UPDATE;
      INSERT INTO stored_image_files (key,state) VALUES ('race','pending')`);
      const insert = `INSERT INTO ${table} (id,${names},"${columns[0]}") VALUES ('new',${values},'https://utfs.io/f/race')`;
      await sql(`SET LOCAL lock_timeout='250ms'`);
      await refuses(insert, '55P03');
      await other('ROLLBACK');
      await sql(insert);
      expect(await rows(`SELECT id FROM ${table} WHERE id='new'`)).toEqual([{ id: 'new' }]);
    }
  );
  it('requires the guard row for new references', async () => {
    await sql(`DELETE FROM stored_image_files WHERE key=''`);
    await refuses(`UPDATE products SET "imageUrl"='https://utfs.io/f/new'`);
  });
  it('identifies a library entry by either URL or source cell', async () => {
    const add = `INSERT INTO emoji_library_items (id,name,source,"updatedAt","imageUrl","sourceRef") VALUES ($1,'Pear','batch',now(),$2,$3)`;
    await sql(add, ['one', 'https://utfs.io/f/one', 'first']);
    await refuses(add, '23505', ['two', 'https://utfs.io/f/one', 'second']);
    await refuses(add, '23505', ['two', 'https://utfs.io/f/two', 'first']);
  });
});
