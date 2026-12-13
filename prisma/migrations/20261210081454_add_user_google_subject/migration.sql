BEGIN;

-- AlterTable
ALTER TABLE "users" ADD COLUMN "googleSubject" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_googleSubject_key" ON "users"("googleSubject");

COMMIT;
