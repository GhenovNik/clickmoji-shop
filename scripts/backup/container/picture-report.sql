-- The picture budget in the restored copy (AGE-2098), one JSON array per line, in any order:
--   ["call", number, callId, month, kind, reserved, recorded, state, ownerHash, accountDeleted,
--     accountExists, attempt]                                    one per row of image_ai_calls
--   ["month", month, spent]                                      one per row of ai_monthly_budgets
--   ["end", calls, months, attempts, attempts without a call, saved pictures, broken pictures]
--                                                                exactly one
-- `attempt` is `none`, `owner` when it is of the account that the call names, or `other`. A month is a
-- whole number of milliseconds since 1970, the same in every session.
--
-- A broken picture is a product whose address leads to a personal picture without a row that has the
-- same token, the same product and its owner. Any address that contains the path is a personal
-- picture. The application must store exactly this path.
--
-- The hash of an account is computed here, not by the function of the copy: that one is checked too.
-- picture-calls.mjs reads this and refuses anything else.
WITH accounts AS MATERIALIZED (
  SELECT encode(sha256(convert_to(id, 'UTF8')), 'hex') AS hash FROM public.users
), attempts AS MATERIALIZED (
  SELECT id, encode(sha256(convert_to("userId", 'UTF8')), 'hex') AS hash
  FROM public.personal_emoji_attempts
)
SELECT json_build_array('call', c.number, c."callId",
  (extract(epoch FROM c."monthStart") * 1000)::bigint, c.kind, c."reservedMicroUsd",
  c."recordedMicroUsd", c.state, c."ownerHash", c."accountDeleted", u.hash IS NOT NULL,
  CASE WHEN a.id IS NULL THEN 'none' WHEN a.hash = c."ownerHash" THEN 'owner' ELSE 'other' END)::text
FROM public.image_ai_calls c
LEFT JOIN accounts u ON u.hash = c."ownerHash"
LEFT JOIN attempts a ON a.id = c."callId"
UNION ALL
SELECT json_build_array('month', (extract(epoch FROM "monthStart") * 1000)::bigint,
  "spentMicroUsd")::text
FROM public.ai_monthly_budgets
UNION ALL
SELECT json_build_array('end',
  (SELECT count(*) FROM public.image_ai_calls),
  (SELECT count(*) FROM public.ai_monthly_budgets),
  (SELECT count(*) FROM public.personal_emoji_attempts),
  (SELECT count(*) FROM public.personal_emoji_attempts a
   WHERE NOT EXISTS (SELECT 1 FROM public.image_ai_calls c WHERE c."callId" = a.id)),
  (SELECT count(*) FROM public.personal_emojis),
  (SELECT count(*) FROM public.products p
   WHERE strpos(p."imageUrl", '/api/personal-emoji/') > 0
     AND NOT EXISTS (SELECT 1 FROM public.personal_emojis e
       WHERE p."imageUrl" = '/api/personal-emoji/' || e.token
         AND e."productId" = p.id AND e."userId" = p."createdById")))::text;
