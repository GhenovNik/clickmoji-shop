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

The family lists have a run of their own, with two browsers, a production build served twice (the switch on and off)
and a real database. Give it a migrated database on this machine whose name ends with `_test`; it adds people and
families, and a small catalogue when there is none. The drafts of new products come from a fake provider on port 3199, so
nothing is paid:

```bash
FAMILY_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/clickmoji_family_test \
  npx playwright test --config playwright.family.config.ts
```

`FAMILY_E2E_SHOTS` and `FAMILY_E2E_VIDEO` name folders for the pictures and the recordings. The ordinary run skips
`tests/e2e/family.spec.ts`, and so does CI. The database tests are `src/lib/family/*.integration.test.ts`
(`INTEGRATION_DATABASE_URL`); `journal.integration.test.ts` there covers who reads the journal and the photos of members.

The path of a guest has a run of the same kind: a production build served with and without the confirmation of an
email, and a real database. Letters and Google are a local fake on port 4139, so nothing leaves this machine:

```bash
GUEST_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/clickmoji_guest_test \
  npx playwright test --config playwright.guest.config.ts
```

`GUEST_E2E_SHOTS` and `GUEST_E2E_VIDEO` name folders for the pictures and the recordings; a recording runs slowly on
purpose. `GUEST_E2E_REUSE_SERVER=1` keeps servers that already run. The ordinary run and CI skip `tests/e2e/guest.spec.ts`. The
database tests are `src/app/api/guest-one-list.integration.test.ts` (`INTEGRATION_DATABASE_URL`).

The screens of the own variants have one more run of this kind: a production build served with the switch on (port 3217)
and off (port 3218), a real database, Chromium and WebKit, a phone and a wide screen:

```bash
OWN_VARIANTS_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/clickmoji_own_variants_test \
  npx playwright test --config playwright.own-variants.config.ts
```

Give it a migrated database without a catalogue: it adds its own small one. `--project phone-webkit` runs one of the four
projects. `OWN_VARIANTS_E2E_SHOTS` and `OWN_VARIANTS_E2E_VIDEO` name folders for the pictures and the recordings; record with
`-g "recorded:"`. The folder of the pictures also gets `press-areas.jsonl`, the measured size of every control. `OWN_VARIANTS_E2E_REUSE_SERVER=1` keeps servers that already run. A long press and a scroll are real touches
in Chromium; WebKit has none for tests, so there the test sends the events of a finger, and the menu of Safari itself needs
a real iPhone. The ordinary run and CI skip `tests/e2e/own-variants.spec.ts`.

«My products» (AGE-2090) has one run too: a production build, a real database and the screens at 375 px in three
languages:

```bash
MY_PRODUCTS_E2E_DATABASE_URL=postgresql://postgres@127.0.0.1:55432/clickmoji_my_products_test \
  npx playwright test --config playwright.my-products.config.ts
```

Give it a migrated database without a catalogue: it adds its own small one. `MY_PRODUCTS_E2E_SHOTS` names a folder for
the pictures, `MY_PRODUCTS_E2E_REUSE_SERVER=1` keeps a server that already runs. The ordinary run and CI skip
`tests/e2e/my-products.spec.ts`. The database tests are `src/app/api/account/products/products.integration.test.ts`
(`INTEGRATION_DATABASE_URL`).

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

An exit code of 0 from `npm run` does not prove that anything ran; see
[A result you can trust](#a-result-you-can-trust).

The steps are `register`, `list`, `products`, `shop`, `complete` and `history`. The catalogue is
invented (`scripts/lib/shopper-journey/catalogue.mjs`).

### Requirements

The command checks these first and names each missing one with its install command: Node.js 22.19 or
newer, npm, Git, tar, PostgreSQL 17 with its contrib modules, ffmpeg with `libx264`, and the Chromium
of the locked Playwright. After an upgrade of Playwright, update `PLAYWRIGHT` in
`scripts/lib/shopper-journey/plan.mjs`; a contract test reminds you.

### Options

| Option                      | Meaning                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `--output <dir>`            | Parent directory of the results; a place inside the repository, another worktree or the Git directory is refused |
| `--break <step>`            | Negative control: the request of this step fails, so the run has to be red                                       |
| `--limit <phase>=<seconds>` | Another time limit for one phase; may be repeated                                                                |
| `--cold`                    | Download the dependencies again instead of using the package cache                                               |
| `--check`                   | Run nothing; judge the finished result in the directory given to `--output`                                      |

Put options after `--`, for example `npm run shopper-journey -- --break history`. The phases are
`workspace`, `database`, `install`, `migrate`, `seed`, `build`, `server`, `walk` and `video`.

### Result

Each run gets a new `/Volumes/980proData/devdisk/tmp/shots-AGE-2024-<random>` directory. The
scheduled sweep removes it after more than two days of inactivity. If the 980 Pro is not mounted
or its temporary directory is missing, the command refuses to run rather than using the system
disk. A drive lost during the run makes the run fail: macOS lets only root create a directory in
`/Volumes`. Use `--output <dir>` to choose a different parent, including on machines without the drive.
Results are in `<parent>/<SHA>/<run>/`. Never commit them or upload them to GitHub.

- `journey.mp4`: H.264, opens on an iPhone. It also exists when a step failed.
- `1-register.png` … `6-history.png`: one snapshot for each step reached.
- `result.md` and `result.json`: the state of each step with its place in the recording, the
  reason of a failure, the visitor's navigation, the external services, the connections, the
  measurements.
- `diagnosis.txt`: the last lines of the failed phase, when a phase failed.

The exit code is 0 only when all steps passed, the database holds exactly what the shopper did, and
the recording and all snapshots exist. It is 1 for a red run (the last line names the step or the
phase), 2 for a refusal before anything was created, and 128 plus the signal number for a cancelled
run. A negative control is always red; the last lines and `negativeControl.noticed` say whether the
step itself noticed.

The visitor's navigation is an observation and does not change the result. After each of the two
reloads of a signed-in page (steps `shop` and `history`) it says whether the bottom navigation of a
visitor was on the screen, before or after the shopper's own or together with it, and for how many
milliseconds, the first paint included. `incomplete` means that the question has no answer, not that
nothing was seen.

### A result you can trust

`npm` reads the `.npmrc` files of the caller before it starts the command. With a `script-shell` in
one of them, `npm run shopper-journey` ends with 0 although nothing ran, and the command cannot
notice that from inside. `npm run` is the convenient form for a person who looks at the recording.

A script, an agent or a gate starts the command with Node directly and with a clean environment, so
that neither an `.npmrc` nor `NODE_OPTIONS` of the caller has an effect. Every attempt gets a new
output directory. The run counts as green only after the check of its result:

```bash
journey() { env -i HOME="$HOME" PATH="$PATH" TMPDIR="${TMPDIR:-/tmp}" node scripts/shopper-journey.mjs "$@"; }
prefix="$(env -i PATH="$PATH" node --input-type=module -e '
  import { shotsPrefix } from "./scripts/lib/shopper-journey/options.mjs";
  console.log(shotsPrefix());
')" || exit 2
output="$(mktemp -d "${prefix}XXXXXX")" || exit 2
journey --output "$output" && journey --check --output "$output"
```

`--check` reads files and needs only Node and Git. It ends with 0 only when the directory holds
exactly one run of the full SHA of `HEAD`, and that run is finished, ordinary (not a negative
control) and passed: each of the six steps once, the database check, no refused connection, nothing
left behind, and a recording and six snapshots that are not empty. Otherwise it ends with 1 and names
the first thing that is wrong; no result at all is one of these cases. Exit code 2 is a refusal, for
example because of uncommitted changes. The `PATH` is still that of the caller: `node` and `git` have
to be the ones you trust.

### What a run can reach

Children get a written-out list of variables, never those of the caller, and no `.env` or `.npmrc`
file. Email, AI, Redis, file storage and Google sign-in are off. A guard in every Node process and a
check in the browser refuse each address except the server and the database of the run; one refused
connection makes the run red. A socket file is judged by its real location, with every symlink
resolved: it has to be inside the directory of the run.

- Observed: connections of Node processes; HTTP(S) and WebSocket of the page.
- Permitted downloads: the locked dependencies from `registry.npmjs.org` and the Prisma engine from
  `binaries.prisma.sh`, both free.
- Not observed: connections of native programs and native modules, for example PostgreSQL, the Prisma
  engine, the compiler of Next.js, ffmpeg and the browser's own services. The run gives them only its
  own addresses, but nothing limits them, so a report without refused connections does not prove that
  there was no outside traffic.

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

### Run the CI integration matrix locally

Use Node 24, `npm ci` and PostgreSQL 17 server and client tools on `PATH`. Start a new
cluster as a non-root user on a free port. Use trust only on an isolated machine: tests
create roles, databases and local clusters as a superuser. Never reuse an application
or Playwright server. From the repository root, in a fresh shell:

```bash
set -e
export PGDATA="$(mktemp -d)/pg17"
initdb -U modal_footer_fixture -A trust --encoding=UTF8 --locale=en_US.UTF-8
pg_ctl -o "-F -p 55451 -h 127.0.0.1 -k ''" -l "$PGDATA/server.log" -w start
trap 'pg_ctl -m immediate -w stop' EXIT
export INTEGRATION_DATABASE_URL=postgresql://modal_footer_fixture@127.0.0.1:55451/clickmoji_modal_footer_test
node tests/run-integration.mjs 1/10
```

Change the port in both places if needed. Run `2/10` through `10/10` in turn or omit the
argument for all files. Use a separate cluster per concurrent run. The script creates
and migrates a fresh database per file (some fixtures require a specific name). This
keeps the AI budget tied to the correct database identity. It refuses pre-existing
databases and drops only databases it created. Discard the cluster after use.

Git supplies `*.integration.test.*` independently of Vitest, including new untracked
files. Shards take turns in decreasing file size order. A missing file, zero tests or
even one skipped test fails the run. Only the two Docker/full-history budget suites
listed below may be fully skipped in the native shards; stale exceptions fail too.

The separate required `restore` job runs both suites and `scripts/backup/test/paid-ai-restore.test.mjs`
serially. It needs a full checkout for the old site and CLI, and a running Docker daemon for
disposable PostgreSQL 17 clusters and the real backup tools. No application database is needed.
With Node 24 and `npm ci` in a clean checkout, run `CLICKMOJI_BACKUP_INTEGRATION=1 node tests/run-restore.mjs`.
Missing, empty or skipped suites fail this job. The `CI` gate requires `validate`, every `integration`
shard and `restore` to succeed.

### Run individual suites manually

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

`src/app/api/account/profile.integration.test.ts` changes the own name through the real guard and route. It
creates and removes its own rows, so it can share that database. `avatar.integration.test.ts` next to it
follows the picture of a user from each of the four places of creation, through the upgrade of a guest
and a sign-in, to the own choice. `photo/photo.integration.test.ts` covers the own photo: its owner and
everybody else, every refused file, and uploads, choices and deletions that run at the same time. The
order is set by a lock that the test holds. The same photo in a browser, with two people, the service
worker and the back button, is `tests/e2e-google-link/own-photo.spec.ts`; it needs the database of that
configuration.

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

`src/lib/variant-owner-column.integration.test.ts` applies a migration to databases that it creates beside the one of
`INTEGRATION_DATABASE_URL` and removes again. It needs a user with `CREATEDB` and PostgreSQL 17 tools on PATH.

Own variants (AGE-1980) have one suite for each part. `INTEGRATION_DATABASE_URL` and `DATABASE_URL` name one migrated database
whose name ends in `_test`. It is only copied: each file makes a copy of its own and removes that one (`src/test/own-database.ts`),
so the user needs `CREATEDB`, and nobody may be connected to the copied database when a file begins:

- `src/lib/own-variants-visibility.integration.test.ts`: every route that reads variants, for the owner and for everybody else;
- `src/lib/services/own-variants.integration.test.ts`: names, similar cards, the limit, deletion;
- `src/lib/services/own-variants-locks.integration.test.ts`: two connections, both orders;
- `src/lib/services/own-variants-tools.integration.test.ts`: the product editor and the tools of the catalogue;
- `src/lib/own-variants-second-read.integration.test.ts`: what changes its visibility between two reads of one answer;
- `src/lib/own-variants-account.integration.test.ts`: the deletion of the owner, who is in a family;
- `src/lib/own-variants-switch.integration.test.ts`: the switch and `npm run check:own-variants`.

The screens without a server and a browser: `src/app/own-variant-screens.test.tsx`.

Without a database: `src/lib/own-variants-source.test.ts` refuses every place that reads or writes variants until it is
entered in one of its two lists, `src/test/own-database.test.ts` keeps the suites above on databases of their own, and
`src/lib/own-variants-conditions.test.ts` runs the commands of `docs/ops.md` on invented answers of Vercel and GitHub.

Paid picture calls (AGE-2098). No test calls a provider: Google is a fake everywhere.

- `src/lib/image-ai-call.test.ts`, without a database: what the door takes, sends and records, and its answers;
- `npm run test:personal-emoji-postgres` starts its own PostgreSQL 17 container and runs the three suites of personal pictures; arguments go to
  vitest, so a file and `-t` run a part. `src/lib/personal-emoji.integration.test.ts`: a press, its id and its refusals (AC-7, AC-8, AC-14);
  `personal-emoji-saved.integration.test.ts`: saving, who gets the picture, the four deletions of an account (AC-9 to AC-11);
  `personal-emoji-tools.integration.test.ts`: `db-transfer`, with the PostgreSQL 17 tools in PATH. With `INTEGRATION_DATABASE_URL` they
  copy its database as below;
- `src/lib/image-ai-call.integration.test.ts`: the account with parallel connections (AC-1 to AC-4, AC-16 (a)). It copies the database of
  `INTEGRATION_DATABASE_URL`, as the suites of own variants do, but the user must be a superuser and the encoding UTF-8;
- `src/lib/picture-budget-open.integration.test.ts` and `src/lib/picture-budget-restore.integration.test.ts` (AC-16): `open`, `close`, `allow` and the
  rest as written in `docs/ops.md`, the site and the CLI of `master` before the accounting, taken from the history of git (a shallow
  clone does not have it), and copies of the real backup. They need Docker and start one container each; run them one after the other:
  `CLICKMOJI_BACKUP_INTEGRATION=1 npx vitest run --no-file-parallelism src/lib/picture-budget-open.integration.test.ts src/lib/picture-budget-restore.integration.test.ts`.

The screens of personal pictures: `src/components/products/PersonalPicture.test.tsx` without a server, and in a browser
`tests/e2e/personal-pictures.spec.ts`. The browser suite builds the site, starts it with the switch as `1`, absent, `admin` and another
value, and a fake Google; it needs a migrated disposable database, a **new one for each run**, because its pictures spend the month of that
database:
`PERSONAL_PICTURES_E2E_DATABASE_URL=<url> npx playwright test --config playwright.personal-pictures.config.ts`.
`PERSONAL_PICTURES_E2E_SHOTS` and `PERSONAL_PICTURES_E2E_VIDEO` name folders for the screenshots and the recording.

A test that mocks the database of a route takes the account of pictures from `src/test/fake-image-account.ts`.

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
`verify:full` omits the audit, WebKit and the PostgreSQL integration matrix.
The required `CI` job checks that both `validate` and the parallel matrix succeeded.

## Expected baseline

- TypeScript: zero errors
- ESLint: zero errors; warnings should be resolved or explicitly justified
- Unit/contract tests: all passing
- Deterministic E2E smoke: all passing
- Production audit: zero high or critical advisories
- Full dependency audit: zero high or critical advisories

Run `npm run verify:full` before a release candidate is pushed.

## Visual check by a model

The automatic checks do not see how a screen looks. Every passed [shopper journey](#shopper-journey-with-a-recording)
therefore puts a directory `visual-check/` into its result: numbered frames and `prompt.md`, the filled
[task](docs/visual-check.md). The command itself asks no model. If the directory could not be made, the
last lines of the command and `result.md` say why; the run stays green.

- **When to look:** after a change of the visible interface, before the review request.
- **How to start:** make the pass, then send one request by subscription, to `gpt-6.2-sol` first, with
  all pictures in order and `prompt.md`, without tools and in an empty working directory. `result` is
  the directory that the command names; the reasoning effort `high` belongs to the tried request:

  ```bash
  images=(); for file in "$result"/visual-check/*.png; do images+=(-i "$file"); done
  codex exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --no-subagents \
    -m gpt-6.2-sol -c model_reasoning_effort=high -s read-only -C "$(mktemp -d)" \
    --disable shell_tool --disable unified_exec \
    --disable apps --disable plugins --disable hooks --disable view_image --disable image_generation \
    "${images[@]}" - < "$result/visual-check/prompt.md"
  ```

- **What to do with the findings:** compare each one with its frame first, because a frame in the middle
  of a smooth change of colour is still sometimes reported. A defect becomes an issue, a matter of taste
  is not repaired, and the findings never block a merge.
