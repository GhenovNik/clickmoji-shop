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
npm run shopper-journey    # The whole shopper's path with a screen recording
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
does not activate the fixture. Set `MODAL_FOOTER_TEST_DATABASE_PORT` (default `55432`) to use a
different loopback fixture database port (#214), and keep `MODAL_FOOTER_TEST_DATABASE_URL` on that
same port. Invalid port values fail closed. Use a free server port (`PLAYWRIGHT_PORT`, default 3000).
`CI=1` disables reuse of a running server and uses one worker.

The text recognizer of the import window runs for real in `tests/e2e/picture-import.spec.ts`, on the
synthetic pictures of `tests/e2e/fixtures/pictures` (drawn by `make.mjs` there). CI runs it in
Chromium. Run it in WebKit, the closest automated check for Safari, after a change of the recognizer:

```bash
CI=1 npx playwright test tests/e2e/picture-import.spec.ts --project=picture-webkit
```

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

## Shopper journey with a recording

One command walks the whole path of a shopper in a phone-sized Chromium (375 px, Russian) with a
real registration and real API answers, and brings a screen recording:

```bash
npm run shopper-journey
```

It works in a clean clone, also without `node_modules`. It tests the commit `HEAD`: the application
is built from the files of that commit in a private directory, so uncommitted changes to tracked
files are refused. Every run has its own PostgreSQL cluster, build, server, browser, ports and
directories. Several runs work at the same time, also from one checkout. The command does not queue
itself: on a shared machine, the person who starts it decides about that.

The steps are `register`, `list`, `products`, `shop`, `complete` and `history`. The catalogue is
invented (`scripts/lib/shopper-journey/catalogue.mjs`).

### Requirements

The command checks these first and names each missing one with its install command: Node.js 22.19 or
newer, npm, Git, tar, PostgreSQL 17 with its contrib modules, ffmpeg with `libx264`, and the Chromium
of the locked Playwright. After an upgrade of Playwright, update `PLAYWRIGHT` in
`scripts/lib/shopper-journey/plan.mjs`; a contract test reminds you.

### Options

| Option                      | Meaning                                                                    |
| --------------------------- | -------------------------------------------------------------------------- |
| `--output <dir>`            | Parent directory of the results; a place inside the repository is refused  |
| `--break <step>`            | Negative control: the request of this step fails, so the run has to be red |
| `--limit <phase>=<seconds>` | Another time limit for one phase; may be repeated                          |
| `--cold`                    | Download the dependencies again instead of using the package cache         |

Put options after `--`, for example `npm run shopper-journey -- --break history`. The phases are
`workspace`, `database`, `install`, `migrate`, `seed`, `build`, `server`, `walk` and `video`.

### Result

Results go to `~/.local/share/dev-harness/artifacts/AGE-2024/<SHA>/<run>/`. Never commit them or
upload them to GitHub.

- `journey.mp4`: H.264, opens on an iPhone. It also exists when a step failed.
- `1-register.png` … `6-history.png`: one snapshot for each step reached.
- `result.md` and `result.json`: the state of each step with its place in the recording, the
  reason of a failure, the external services, the measurements.
- `diagnosis.txt`: the last lines of the failed phase, when a phase failed.

The exit code is 0 only when all steps passed, the database holds exactly what the shopper did, and
the recording and all snapshots exist. It is 1 for a red run (the last line names the step or the
phase), 2 for a refusal before anything was created, and 128 plus the signal number for a cancelled
run. A negative control is always red; the last lines and `negativeControl.noticed` say whether the
step itself noticed.

### What a run can reach

Children get a written-out list of variables, never those of the caller, and no `.env` or `.npmrc`
file. Email, AI, Redis, file storage and Google sign-in are off. A guard in every Node process and a
check in the browser refuse each address except the server and the database of the run; one refused
connection makes the run red. The only outside traffic is the free download of the locked
dependencies from `registry.npmjs.org` and of the Prisma engine from `binaries.prisma.sh`. The guard
covers Node and the page, not native programs such as PostgreSQL or the Prisma engine; these get
only the addresses of the run.

### Cleanup

A run removes its processes and its private directory after success, failure, Ctrl-C, SIGTERM and
SIGHUP. A cancelled run also leaves no result. What stays on purpose is the npm download cache in
`~/.cache/clickmoji-shopper-journey`; npm checks each package in it against the lockfile, and you
can delete it when no run is active.

After SIGKILL or a power loss, look for `clickmoji-journey-*` in `$TMPDIR`, and also in the directory
of `getconf DARWIN_USER_TEMP_DIR` (macOS) or in `/tmp` (Linux):

1. Open `run.json` there. If the process `runner` is alive, the run is still working: leave it.
2. For each entry of `processes`, compare `ps -o lstart=,comm= -p <pid>` with `started` and
   `command`. Stop only the processes for which both agree: `kill <pid>`, and `kill -INT <pid>` for
   `postgres`.
3. Delete this one directory, and a `.<run>.partial` directory next to the results if there is one.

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
restore. `src/app/api/lists/import-text/import-text.integration.test.ts` runs "import list from
text" end to end the same way, with only the `@google/genai` SDK faked. Import and quota suites
also have PostgreSQL coverage:

```bash
INTEGRATION_DATABASE_URL="${INTEGRATION_DATABASE_URL:?}" npx vitest run src/app/api/lists/import-text src/components/shopping src/lib/ai-quota
```

Use UTF-8 with Unicode case conversion (tested on PostgreSQL 17 with ICU locale `und`).
The guest upgrade suite enables the simulated Google callbacks with fixture settings.
Quota and import tests use a synthetic monthly limit for simulated provider accounting.
The monthly budget has a separate denial and concurrency test. For the image locale suite,
set `IMAGE_LOCALE_TEST_DATABASE_URL` to a migrated database accepted by the modal fixture
guard. Run that suite separately from the browser process.

### Dedicated integration fixtures

Some additional suites truncate tables. Give each a fresh, disposable database on
`127.0.0.1`. Apply migrations, set both `INTEGRATION_DATABASE_URL` and `DATABASE_URL` to
that database, and run only the corresponding file with `npx vitest run <file>`.
The following names match the fixtures used in the local checks.

| Database                  | Test                                                           |
| ------------------------- | -------------------------------------------------------------- |
| `account_delete_test`     | `src/lib/account-delete.integration.test.ts`                   |
| `account_visibility_test` | `src/lib/auth-visibility.integration.test.ts`                  |
| `localized_pictures_test` | `scripts/lib/localized-pictures-backfill.integration.test.ts`  |
| `catalog_cleanup_test`    | `src/lib/services/catalog-cleanup.integration.test.ts`         |
| `legacy_locales_test`     | `src/lib/services/emoji-legacy-ru-locales.integration.test.ts` |
| `queue_replace_test`      | `src/lib/services/emoji-queue-replace.integration.test.ts`     |
| `repair_fixture_test`     | `src/lib/services/catalog-image-repair.integration.test.ts`    |

The queue reconciliation cases pass `--check-catalog` explicitly. A plain CLI preview
ignores the database URL.

The stored image suites each use a different variable with their own local, disposable,
migrated database on `127.0.0.1`. Set `STORED_IMAGE_TEST_DATABASE_URL` to the URL for
`stored_image_delete_test` and `STORED_IMAGE_GUARD_TEST_DATABASE_URL` to the URL for
`stored_image_delete_r2_test`. Run
`npx vitest run src/app/api/emoji/delete/route.integration.test.ts src/lib/services/stored-image-deletion.integration.test.ts`.

With PostgreSQL 17 tools on PATH, the maintenance suite creates
and stops its own local clusters via
`AGE_1896_LOCAL_POSTGRES=1 npx vitest run src/test/db-maintenance.integration.test.ts`.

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
