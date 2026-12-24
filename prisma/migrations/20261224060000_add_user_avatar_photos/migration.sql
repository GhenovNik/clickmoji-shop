BEGIN;
-- The foreign key locks "users" against writes (not reads) from ADD CONSTRAINT until COMMIT, so it comes last.
-- If "users" is busy, the migration fails within 5 seconds instead of queueing writers behind it; nothing is added then.
SET LOCAL lock_timeout = '5s';

-- The personal photo: at most one per user, deleted with the user. Its address is the random token, not the user id.
CREATE TABLE "user_avatar_photos" (
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_avatar_photos_pkey" PRIMARY KEY ("userId"),
    -- Not empty and at most 150 KB.
    CONSTRAINT "user_avatar_photos_bytes_check" CHECK (octet_length("bytes") BETWEEN 1 AND 153600)
);

-- CreateIndex
CREATE UNIQUE INDEX "user_avatar_photos_token_key" ON "user_avatar_photos"("token");

-- AddForeignKey
ALTER TABLE "user_avatar_photos" ADD CONSTRAINT "user_avatar_photos_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
