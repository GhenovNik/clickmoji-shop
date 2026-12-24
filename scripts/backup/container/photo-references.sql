-- Own photos (AGE-2111) in the restored copy: how many people have a `users.image` that leads to an
-- own photo without a row in `user_avatar_photos` of the same person and with the same token. The
-- row can be missing, belong to somebody else or have another token; an address with a damaged end
-- or with a host before the path is broken as well. Prints one line: that number, or `no-users` for
-- a database without the table. Only the number leaves this query.
--
-- The path is PHOTO_PATH of src/lib/avatars.ts, and any image that contains it is a photo, as in
-- isPhotoPath(). photo.integration.test.ts runs this file on photos that the application stored.
SELECT CASE
  WHEN to_regclass('public.users') IS NULL THEN 'no-users'
  ELSE (xpath('/row/broken/text()', query_to_xml(
    'SELECT count(*) AS broken FROM public.users u WHERE strpos(u.image, ''/api/account/photo/'') > 0'
    || CASE
      WHEN to_regclass('public.user_avatar_photos') IS NULL THEN ''
      ELSE ' AND NOT EXISTS (SELECT 1 FROM public.user_avatar_photos p
        WHERE p."userId" = u.id AND u.image = ''/api/account/photo/'' || p.token)'
    END,
    false, true, '')))[1]::text
END;
