-- Invented rows for integration.test.mjs, over the real migrations of the families. `@id` is replaced.
-- A family of one person with a list of two items, an event, a notification and a product.
INSERT INTO users (id) VALUES ('u-@id');
INSERT INTO families (id, name) VALUES ('@id', 'invented');
INSERT INTO family_members ("userId", "familyId") VALUES ('u-@id', '@id');
INSERT INTO family_lists (id, "familyId", name, "authorId", "updatedAt")
VALUES ('l-@id', '@id', 'invented', 'u-@id', now());
INSERT INTO family_items (id, "listId", "productName", "updatedAt")
VALUES ('1-@id', 'l-@id', 'x', now()), ('2-@id', 'l-@id', 'y', now());
INSERT INTO family_events (id, "familyId", type) VALUES ('e-@id', '@id', 'invented');
INSERT INTO family_notifications (id, "recipientId", "listId", event)
VALUES ('n-@id', 'u-@id', 'l-@id', 'published');
SELECT set_config('clickmoji.family_product_write', '@id', false);
INSERT INTO products (id, "familyId") VALUES ('p-@id', '@id');
SELECT set_config('clickmoji.family_product_write', '', false);
-- Ten shared products beside it, so that the product of one family is below the guard of 20%.
INSERT INTO products (id, "isGlobal") SELECT 'shared-@id-' || g, true FROM generate_series(1, 10) g;
