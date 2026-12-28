// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { ruleDatabase } from '@/test/db-rules';

// A UNIQUE NOT NULL replacement may still satisfy all incoming foreign keys.
// Only these structural contracts need catalog inspection; the rest use writes.
describe.skipIf(!process.env.INTEGRATION_DATABASE_URL)('database identity contracts', () => {
  const { rows } = ruleDatabase('SELECT 1');
  it('preserves primary key columns in order and the privilege and lookup scope of ledger functions', async () => {
    const keys =
      await rows(`SELECT rel.relname, array_agg(a.attname::text ORDER BY k.ord) AS columns
      FROM pg_constraint c JOIN pg_class rel ON rel.oid=c.conrelid
      CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(num,ord)
      JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num
      WHERE c.connamespace='public'::regnamespace AND c.contype='p' AND rel.relname <> '_prisma_migrations'
      GROUP BY rel.relname`);
    const byId = [
      'categories',
      'email_verification_tokens',
      'emoji_library_items',
      'families',
      'family_events',
      'family_items',
      'family_lists',
      'family_notifications',
      'family_removals',
      'favorites',
      'funnel_events',
      'image_ai_call_place',
      'items',
      'list_histories',
      'list_history_items',
      'lists',
      'password_reset_tokens',
      'personal_emoji_attempts',
      'product_variants',
      'products',
      'users',
      'variant_favorites',
    ];
    expect(Object.fromEntries(keys.map((row) => [row.relname, row.columns]))).toMatchObject({
      ...Object.fromEntries(byId.map((table) => [table, ['id']])),
      ai_monthly_budgets: ['monthStart'],
      ai_usage_counters: ['userId', 'windowStart'],
      family_members: ['userId'],
      image_ai_calls: ['callId'],
      import_requests: ['userId', 'requestId'],
      own_product_saves: ['userId'],
      personal_emoji_drafts: ['userId'],
      personal_emojis: ['token'],
      stored_image_files: ['key'],
      user_avatar_photos: ['userId'],
    });
    const definers = ['guard_ai_monthly_budget()', 'handle_personal_emoji_attempt_deletion()'];
    const signatures = [
      ...definers,
      'ai_database_identity()',
      'image_ai_owner_hash(text)',
      'guard_image_ai_call_place()',
      'guard_image_ai_call()',
      'check_personal_image_ai_call()',
      'guard_personal_emoji_attempt()',
      'check_ai_month_covers_picture_calls(timestamp without time zone)',
      'check_image_ai_call_month()',
    ];
    const functions = await rows(`SELECT oid::regprocedure::text AS signature, prosecdef, proconfig
      FROM pg_proc WHERE pronamespace='public'::regnamespace`);
    for (const signature of signatures) {
      expect(
        functions.find((row) => row.signature === signature),
        signature
      ).toMatchObject({
        prosecdef: definers.includes(signature),
        proconfig: expect.arrayContaining(['search_path=""']),
      });
    }
  });
});
