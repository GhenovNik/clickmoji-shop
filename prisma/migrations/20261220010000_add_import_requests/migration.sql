-- CreateTable
CREATE TABLE "import_requests" (
    "userId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "written" JSON,
    "parseStartedAt" TIMESTAMP(3),
    "parse" JSON,
    "response" JSON,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "import_requests_pkey" PRIMARY KEY ("userId","requestId")
);

-- CreateIndex
CREATE INDEX "import_requests_expiresAt_idx" ON "import_requests"("expiresAt");

-- AddForeignKey
ALTER TABLE "import_requests" ADD CONSTRAINT "import_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

