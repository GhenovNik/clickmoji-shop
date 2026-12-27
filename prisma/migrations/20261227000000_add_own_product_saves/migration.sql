SET LOCAL lock_timeout = '5s';

CREATE TABLE "own_product_saves" (
    "userId" TEXT NOT NULL,
    "savedAt" TIMESTAMP(3)[] NOT NULL DEFAULT ARRAY[]::TIMESTAMP(3)[],

    CONSTRAINT "own_product_saves_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "own_product_saves_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
