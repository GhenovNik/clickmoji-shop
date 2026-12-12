# Testing Guide

This project uses TypeScript, ESLint, Prettier, Vitest, and Playwright. The default quality gates
are designed to run without access to production services.

## Quick reference

```bash
npm run format:check       # Repository formatting
npm run check              # Prisma generation, typecheck, lint, and unit tests
npm run build              # Production build
npm run test:coverage      # Unit tests with text, JSON, and HTML coverage
npm run test:e2e:smoke     # Chromium smoke with a loopback fixture
npm run test:e2e           # Full browser suite with a prepared database
npm run verify             # Formatting, check, and build
npm run verify:full        # Full verification plus deterministic browser smoke
```

## Unit and contract tests

Vitest discovers `src/**/*.{test,spec}.{ts,tsx}` and `scripts/lib/**/*.{test,spec}.ts`. The default environment is JSDOM. Some suites request Node explicitly. Shared setup lives in
`src/test/setup.ts`.

```bash
npm run test
npm run test:watch
npm run test:ui
npm run test:coverage
```

Contract tests protect a small number of cross-file invariants such as documentation/auth labels,
the active-list database constraint, the Playwright-only auth bypass, client-state ownership, and
the UploadThing dependency override. They complement behavior tests; they are not a replacement for
API or browser coverage.

## Deterministic browser smoke

Selected mocked scenarios run without requiring PostgreSQL. For example, try
`npx playwright test tests/e2e/history.spec.ts --project=chromium` with Chromium installed.

**The full smoke command and `npm run verify:full` require the local PostgreSQL fixture.**
Admin modal tests depend on a real row. Use a fresh disposable service on the same loopback
address as CI. Run the following from a clean checkout with dependencies installed and no
production configuration. The fixture values are public and intended only for local testing.

```bash
docker run --rm -d --name clickmoji-modal-test -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=modal_footer_fixture -e POSTGRES_PASSWORD=modal_footer_fixture \
  -e POSTGRES_DB=clickmoji_modal_footer_test postgres:17-alpine
export MODAL_FOOTER_TEST_DATABASE_URL=postgresql://modal_footer_fixture:modal_footer_fixture@127.0.0.1:55432/clickmoji_modal_footer_test
# Wait for "accepting connections" before starting the browser suite.
docker exec clickmoji-modal-test pg_isready -h 127.0.0.1 -U modal_footer_fixture -d clickmoji_modal_footer_test
npx playwright install --with-deps chromium webkit
CI=1 npm run test:e2e:smoke
CI=1 npx playwright test tests/e2e/modal-footer.spec.ts --project=modal-webkit
# Stop only the disposable container you just started, after all tests.
docker stop clickmoji-modal-test
```

Playwright validates the exact fixture URL, deploys migrations and upserts a synthetic admin.
The web server uses this URL or a closed loopback port if unset. Setting `DATABASE_URL` alone
does not activate the fixture. Use a free port (`PLAYWRIGHT_PORT`, default 3000).
`CI=1` disables reuse of a running server and uses one worker.

When bundled Chromium is unavailable locally, use an installed Chrome binary:

```bash
PLAYWRIGHT_CHROMIUM_CHANNEL=chrome npm run test:e2e:smoke
```

### Test-only authentication bypass

The Playwright web server sets `PLAYWRIGHT_AUTH_BYPASS=1` and a dedicated token. Protected-page
access is bypassed only when both the environment flag and the matching `clickmoji-e2e-auth` cookie
are present.

Rules:

- Never configure `PLAYWRIGHT_AUTH_BYPASS` in preview or production environments.
- Never reuse the bypass token as an application secret.
- Keep the bypass gated in `src/proxy.ts` and covered by contract tests.
- Browser fixtures belong in `tests/e2e/fixtures` and must contain synthetic data only.

## Database-backed browser tests

Keep the fixture above running for `CI=1 npm run test:e2e`. The complete suite includes
registration and API calls, plus scenarios with their own fixture prerequisites. A smoke
pass covers only tests tagged `@smoke` in Chromium. Keep optional external integrations off.

## Database-backed Vitest suites

Use a separate disposable PostgreSQL database with migrations applied. The test processes
write rows and exercise locks and rollback. Use a fresh database for each independent run.
Do not point this at your application database or at the Playwright fixture.

```bash
# Set INTEGRATION_DATABASE_URL to the dedicated disposable database first.
DATABASE_URL="${INTEGRATION_DATABASE_URL:?}" npx prisma migrate deploy
npx vitest run --no-file-parallelism src/app/api/catalog-edits.integration.test.ts src/app/api/list-operations.integration.test.ts
```

Export `INTEGRATION_DATABASE_URL` so both commands receive it. Without that variable,
conditional suites are skipped even if Playwright has a database. Catalog tests cover retries,
visibility, concurrent inserts and rollback. The list suite covers batch add, completion and
restore. Import and quota suites also have PostgreSQL coverage.

## CI

[The workflow](.github/workflows/ci.yml) targets pulls and pushes to `master` and `develop`.
It installs locked dependencies, checks formatting, runs the dependency audit, typecheck,
lint, Vitest, a production build, Chromium smoke and the WebKit modal regression.
`verify:full` omits the audit and WebKit. Database-backed Vitest suites need a separate run.
The final CI job depends on validation.

## Expected baseline

- TypeScript: zero errors
- ESLint: zero errors; warnings should be resolved or explicitly justified
- Unit/contract tests: all passing
- Deterministic E2E smoke: all passing
- Production audit: zero high or critical advisories
- Full dependency audit: zero high or critical advisories

Run `npm run verify:full` before a release candidate is pushed.
