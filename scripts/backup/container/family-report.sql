-- The families in the restored copy (AGE-2097), one JSON array per line, in any order:
--   ["family", id, members, lists, items, events, notifications, products]   one per row of families
--   ["mark", familyId, number, id, reason, familyEnded, members, lists, items, events,
--     notifications, products, createdAt]                                     one per family_removals
--   ["end", families, products of families, marks]                            exactly one
-- The time is a whole number of milliseconds since 1970: a `timestamp` without a time zone gives the
-- same number in every session, whatever its time zone, date style or locale is. JSON escapes a line
-- break in an id, so one line is always one row. families.mjs reads this and refuses anything else.
SELECT json_build_array('family', f.id,
  (SELECT count(*) FROM public.family_members m WHERE m."familyId" = f.id),
  (SELECT count(*) FROM public.family_lists l WHERE l."familyId" = f.id),
  (SELECT count(*) FROM public.family_items i JOIN public.family_lists l ON l.id = i."listId"
   WHERE l."familyId" = f.id),
  (SELECT count(*) FROM public.family_events e WHERE e."familyId" = f.id),
  (SELECT count(*) FROM public.family_notifications n JOIN public.family_lists l ON l.id = n."listId"
   WHERE l."familyId" = f.id),
  (SELECT count(*) FROM public.products p WHERE p."familyId" = f.id))::text
FROM public.families f
UNION ALL
SELECT json_build_array('mark', r."familyId", r.number, r.id, r.reason, r."familyEnded",
  r.members, r.lists, r.items, r.events, r.notifications, r.products,
  (extract(epoch FROM r."createdAt") * 1000)::bigint)::text
FROM public.family_removals r
UNION ALL
SELECT json_build_array('end',
  (SELECT count(*) FROM public.families),
  (SELECT count(*) FROM public.products WHERE "familyId" IS NOT NULL),
  (SELECT count(*) FROM public.family_removals))::text;
