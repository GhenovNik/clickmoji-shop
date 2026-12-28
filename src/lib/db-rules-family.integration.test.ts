// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { catalog, people, ruleDatabase } from '@/test/db-rules';

const familyProduct = `INSERT INTO products (id,name,"nameEn",emoji,"categoryId","familyId","isGlobal","updatedAt")
  VALUES ('private','Jam','Jam','','c','f',false,now())`;
const leave = `DELETE FROM family_members WHERE "userId" = 'a'`;
const remove = `DELETE FROM users WHERE id = 'a'`;

describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('family integrity', () => {
  const { sql, rows, refuses, other } = ruleDatabase(`${people}${catalog}
    INSERT INTO families (id,name,"inviteHash","inviteUntil",revision) VALUES
      ('f','Home','hash',now(),7), ('second','Other','other',now(),9);
    INSERT INTO family_members ("userId","familyId") VALUES ('a','f'), ('b','f');
    INSERT INTO family_lists (id,"familyId",name,"authorId","assigneeId","completedById","publishedAt","completedAt","updatedAt") VALUES
      ('draft','f','Mine','a',NULL,NULL,NULL,NULL,'2000-01-01'),
      ('keep','f','Yours','b',NULL,NULL,NULL,NULL,'2000-01-01'),
      ('open','f','Open','a','a',NULL,now(),NULL,'2000-01-01'),
      ('done','f','Done','a','a','a',now(),now(),'2000-01-01');
    INSERT INTO family_items (id,"listId","productId","variantId","productName","variantName",note,"isPurchased","addedById","purchasedById","updatedAt")
      VALUES ('i','done','p','v','Apple','Red','two',true,'a','a',now());
    INSERT INTO family_events (id,"familyId","actorId","subjectId",type,"listId") VALUES ('e','f','a','a','published','done');
    INSERT INTO family_notifications (id,"recipientId","actorId","listId",event) VALUES
      ('n','b','a','done','published'), ('mine','a','b','done','published');`);

  it('keeps published lists, clears only live assignments and records one UTC departure', async () => {
    await sql(`SET LOCAL TIME ZONE 'Pacific/Honolulu'; ${leave}`);
    expect(await rows(`SELECT id,"assigneeId" FROM family_lists ORDER BY id`)).toEqual([
      { id: 'done', assigneeId: 'a' },
      { id: 'keep', assigneeId: null },
      { id: 'open', assigneeId: null },
    ]);
    expect(
      await rows(
        `SELECT id,"inviteHash","inviteUntil" IS NULL AS closed,revision FROM families ORDER BY id`
      )
    ).toEqual([
      { id: 'f', inviteHash: null, closed: true, revision: 8 },
      { id: 'second', inviteHash: 'other', closed: false, revision: 9 },
    ]);
    expect(
      await rows(`SELECT type,"actorId","subjectId", e."createdAt" = l."updatedAt" AS changed,
      abs(extract(epoch FROM (clock_timestamp() AT TIME ZONE 'UTC' - e."createdAt"))) < 60 AS recent
      FROM family_events e CROSS JOIN family_lists l WHERE e.id <> 'e' AND l.id='open'`)
    ).toEqual([
      { type: 'member_left', actorId: null, subjectId: 'a', changed: true, recent: true },
    ]);
    expect(await rows('SELECT id FROM family_notifications')).toEqual([{ id: 'n' }]);
  });

  it('does not let account deletion end a family implicitly', async () => {
    // With two members the event for the missing user can itself cause 23503,
    // masking an accidental cascade. The last departure writes no such event.
    await sql(`DELETE FROM family_members WHERE "userId"='b'`);
    await refuses(remove, '23503');
    expect(await rows(`SELECT id FROM families WHERE id='f'`)).toEqual([{ id: 'f' }]);
  });

  it('keeps the published list itself when the author, assignee and finisher are deleted', async () => {
    // No dependent items or events: their own foreign keys could mask the lost list.
    await sql(`${leave}; DELETE FROM family_items; DELETE FROM family_notifications;
      DELETE FROM family_events; ${remove}`);
    expect(
      await rows(`SELECT id FROM family_lists WHERE "publishedAt" IS NOT NULL ORDER BY id`)
    ).toEqual([{ id: 'done' }, { id: 'open' }]);
  });

  it('requires departure before account deletion and anonymizes the surviving records', async () => {
    await refuses(remove, '23503');
    await sql(
      `SET LOCAL clickmoji.family_departure_actor='b'; SET LOCAL clickmoji.family_departure_reason='removed'; ${leave}`
    );
    expect(
      await rows(`SELECT "actorId","subjectId" FROM family_events WHERE type='member_removed'`)
    ).toEqual([{ actorId: 'b', subjectId: 'a' }]);
    await sql(remove);
    expect(
      await rows(
        `SELECT id,"authorId","assigneeId","completedById" FROM family_lists WHERE "publishedAt" IS NOT NULL ORDER BY id`
      )
    ).toEqual(
      ['done', 'open'].map((id) => ({ id, authorId: null, assigneeId: null, completedById: null }))
    );
    expect(await rows(`SELECT "actorId","subjectId" FROM family_events WHERE id='e'`)).toEqual([
      { actorId: null, subjectId: null },
    ]);
    expect(await rows(`SELECT "actorId" FROM family_notifications WHERE id='n'`)).toEqual([
      { actorId: null },
    ]);
    expect(
      await rows(`SELECT id,"addedById","purchasedById",note,"isPurchased" FROM family_items`)
    ).toEqual([{ id: 'i', addedById: null, purchasedById: null, note: 'two', isPurchased: true }]);
  });

  it.each([
    ['product_variants', 'p'],
    ['products', null],
  ])('keeps the purchased snapshot after deleting %s', async (table, productId) => {
    await sql(`DELETE FROM ${table}`);
    expect(
      await rows(
        `SELECT id,"productId","variantId","productName","variantName",note,"isPurchased" FROM family_items`
      )
    ).toEqual([
      {
        id: 'i',
        productId,
        variantId: null,
        productName: 'Apple',
        variantName: 'Red',
        note: 'two',
        isPurchased: true,
      },
    ]);
  });

  it('removes items and notices, but not the journal, with a list', async () => {
    await sql(`DELETE FROM family_lists WHERE id='done'`);
    expect(await rows('SELECT id FROM family_items')).toEqual([]);
    expect(await rows('SELECT id FROM family_notifications')).toEqual([]);
    expect(await rows('SELECT "listId" FROM family_events')).toEqual([{ listId: null }]);
  });

  it('cascades a direct family deletion without processing another departure', async () => {
    await sql(`DELETE FROM families WHERE id='f'`);
    for (const table of ['family_members', 'family_lists', 'family_events']) {
      expect(await rows(`SELECT 1 FROM ${table}`), table).toEqual([]);
    }
  });

  it('the last departure deletes private products and restores the previous write scope', async () => {
    await sql(`SET LOCAL clickmoji.family_product_write='f'; ${familyProduct};
      SET LOCAL clickmoji.family_product_write='second'; ${leave}; DELETE FROM family_members WHERE "userId"='b'`);
    expect(await rows('SELECT id FROM families')).toEqual([{ id: 'second' }]);
    expect(await rows('SELECT id FROM products')).toEqual([{ id: 'p' }]);
    expect(await rows(`SELECT current_setting('clickmoji.family_product_write') AS scope`)).toEqual(
      [{ scope: 'second' }]
    );
  });

  it('validates invitations, notification identity, completion and departure reason', async () => {
    await refuses(`UPDATE families SET "inviteHash"='hash' WHERE id='second'`, '23505');
    await refuses(
      `INSERT INTO family_notifications (id,"recipientId","listId",event) VALUES ('dup','b','done','published')`,
      '23505'
    );
    await refuses(`UPDATE family_lists SET "completedAt"=now() WHERE id='draft'`);
    await sql(`SET LOCAL clickmoji.family_departure_reason='unknown'`);
    await refuses(leave, '22023');
  });

  it('neither authorizes a different family nor permits a private product to change scope or gain variants', async () => {
    await sql(`SET LOCAL clickmoji.family_product_write='second'`);
    await refuses(familyProduct);
    await sql(`SET LOCAL clickmoji.family_product_write='f'; ${familyProduct}`);
    await refuses(`UPDATE products SET "familyId"='second' WHERE id='private'`);
    await refuses(`UPDATE products SET "isGlobal"=true WHERE id='private'`);
    await refuses(`UPDATE product_variants SET "productId"='private' WHERE id='v'`);
  });

  it('rejects cleanup of another family’s private product', async () => {
    await sql(`SET LOCAL clickmoji.family_product_write='f'; ${familyProduct};
      SET LOCAL clickmoji.family_product_write='second'`);
    await refuses(`DELETE FROM products WHERE id='private'`);
    expect(await rows(`SELECT id FROM products WHERE id='private'`)).toEqual([{ id: 'private' }]);
  });

  it('waits for an in-flight join before deciding that the last member left', async () => {
    await other(`INSERT INTO families (id,name) VALUES ('race','Race');
      INSERT INTO users (id,email,"updatedAt") VALUES ('join','join@example.test',now());
      COMMIT; BEGIN`);
    await sql(`INSERT INTO users (id,email,"updatedAt") VALUES ('last','last@example.test',now());
      INSERT INTO family_members ("userId","familyId") VALUES ('last','race')`);
    await other(`INSERT INTO family_members ("userId","familyId") VALUES ('join','race')`);
    const [{ pid }] = await rows('SELECT pg_backend_pid() AS pid');
    const pending = sql(`DELETE FROM family_members WHERE "userId"='last'`);
    // Observe the lock before releasing the join. A wait alone does not prove that
    // the membership was re-read: the cascading DELETE could also have waited.
    const settled = Promise.allSettled([pending]);
    try {
      await expect
        .poll(
          async () =>
            (await other(`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid})) AS waiting`))
              .rows[0].waiting,
          { timeout: 1500 }
        )
        .toBe(true);
      await other('COMMIT');
      await pending;
      expect(await rows(`SELECT "userId" FROM family_members WHERE "familyId"='race'`)).toEqual([
        { userId: 'join' },
      ]);
    } finally {
      await other('ROLLBACK');
      await settled;
      await sql('ROLLBACK');
      await other(`DELETE FROM families WHERE id='race'; DELETE FROM users WHERE id='join'`);
    }
  });

  it('checks the final product even when it appears just before the variant is written', async () => {
    // The last BEFORE trigger supplies the parent. A premature check would miss it.
    await sql(`SET LOCAL clickmoji.family_product_write='f';
      CREATE FUNCTION pg_temp.supply_parent() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN ${familyProduct}; RETURN NEW; END $$;
      CREATE TRIGGER zz_supply_parent BEFORE UPDATE ON product_variants
        FOR EACH ROW EXECUTE FUNCTION pg_temp.supply_parent()`);
    await refuses(`UPDATE product_variants SET "productId"='private' WHERE id='v'`);
  });
});
