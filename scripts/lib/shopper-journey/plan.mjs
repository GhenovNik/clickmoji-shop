// The fixed plan of the shopper's pass (AGE-2024): its steps, phases, limits and what is switched
// off. Plain data, shared by the command, the Playwright scenario and the tests.

export const STEPS = ['register', 'list', 'products', 'shop', 'complete', 'history'];

/** The steps that reload a page of the signed-in shopper. */
export const RELOADED_STEPS = ['shop', 'history'];

/** The files of a finished run, and the version of result.json: another shape is another number. */
export const VIDEO_FILE = 'journey.mp4';
export const snapshotName = (step) => `${STEPS.indexOf(step) + 1}-${step}.png`;
export const RESULT_SCHEMA = 2;

/**
 * The request each step cannot do without. `--break <step>` makes this request fail in the browser;
 * the checks of the step stay as they are and have to notice.
 */
export const STEP_REQUESTS = {
  register: { method: 'POST', path: /^\/api\/auth\/register$/ },
  list: { method: 'POST', path: /^\/api\/lists$/ },
  products: { method: 'POST', path: /^\/api\/lists\/[^/]+\/items$/ },
  shop: { method: 'PUT', path: /^\/api\/lists\/[^/]+\/items\/[^/]+$/ },
  complete: { method: 'POST', path: /^\/api\/history$/ },
  history: { method: 'GET', path: /^\/api\/history$/ },
};

/** Phases in order, with the time limit of each in seconds. */
export const PHASES = {
  workspace: 120,
  database: 120,
  install: 900,
  migrate: 300,
  seed: 120,
  build: 900,
  server: 180,
  walk: 420,
  video: 300,
};

/**
 * The Playwright version of package-lock.json and its browser revisions. A clean clone has no
 * node_modules to ask, so they are written here; contract.test.ts compares them with the real package
 * and fails after an upgrade until this is updated.
 */
export const PLAYWRIGHT = {
  version: '1.64.1',
  chromiumHeadlessShell: '1248',
};

export const PHONE = { width: 375, height: 812, scale: 2 };

/**
 * The frames and the task for a model that looks at the screens. Not a phase of the pass: no failure
 * here changes the result, so its limit is no option and result.json does not name it.
 */
export const VISUAL_CHECK = {
  directory: 'visual-check',
  template: 'docs/visual-check.md',
  map: 'docs/screen-map.md',
  /** The share of the picture that has to change, for the filter `select` of ffmpeg. */
  change: 0.02,
  width: 500,
  seconds: 300,
};

/** How long a finished step stays on the screen, so that a person can see it in the recording. */
export const STEP_HOLD_MS = 2000;

export const SERVICES = {
  email: 'off: registration signs in at once and sends no letter',
  imageGeneration: 'off: no provider key',
  otherAi: 'off: no provider key',
  redis: 'off: the rate limit counts in the memory of the server',
  fileStorage: 'off: no token; catalogue pictures are inside the synthetic rows',
  googleSignIn: 'off: no client id',
};

/**
 * What a run knows about its connections. The report, result.json and TESTING_GUIDE.md say the same;
 * contract.test.ts compares them.
 */
export const NETWORK_SCOPE = {
  observed: 'connections of Node processes; HTTP(S) and WebSocket of the page',
  notObserved: 'connections of native programs and native modules',
};

/** The permitted downloads: the locked dependencies and the Prisma engine, both free. */
export const DOWNLOAD_HOSTS = ['registry.npmjs.org:443', 'binaries.prisma.sh:443'];
