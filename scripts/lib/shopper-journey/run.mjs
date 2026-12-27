import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { markCategoryId } from './catalogue.mjs';
import { configurationFiles, createEnvironments } from './environment.mjs';
import { firstLine, gitEnvironment, guardOutput, Refusal } from './options.mjs';
import {
  NETWORK_SCOPE,
  PHONE,
  PLAYWRIGHT,
  RESULT_SCHEMA,
  SERVICES,
  VISUAL_CHECK,
} from './plan.mjs';
import { ProcessLedger } from './processes.mjs';
import { judge, plain, readSteps, renderReport } from './report.mjs';
import { makePrivateDirectories, startPostgres, startServer } from './services.mjs';
import { completeSnapshots, makeVideo, readJsonLines } from './video.mjs';
import { readObservations } from './visitor-navigation.mjs';
import { addVisualCheck, makeVisualCheck } from './visual-check.mjs';

export const RUN_PREFIX = 'clickmoji-journey-';

export class Cancelled extends Error {}
class PhaseFailure extends Error {
  constructor(phase, reason, log, { timedOut = false } = {}) {
    super(reason);
    this.phase = phase;
    this.log = log;
    this.timedOut = timedOut;
  }
}

/** Runs the phases one after another, each with its limit, its children and its own failure. */
export class Phases {
  done = [];
  current = 'preparation';
  #ledger;
  #limits;
  #logs;
  #cancelled;
  #say;
  #verify;

  constructor({ ledger, limits, logs, cancelled, say = () => {}, verify }) {
    this.#ledger = ledger;
    this.#limits = limits;
    this.#logs = logs;
    this.#cancelled = cancelled;
    this.#say = say;
    this.#verify = verify;
  }

  async run(name, work) {
    if (this.#cancelled.signal) throw new Cancelled();
    this.current = name;
    const started = performance.now();
    const context = this.#context(name);
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const reason = `did not finish in its limit of ${this.#limits[name]} seconds`;
        reject(new PhaseFailure(name, reason, context.log, { timedOut: true }));
      }, this.#limits[name] * 1000);
    });
    const phase = { name, status: 'failed', seconds: 0 };
    this.done.push(phase);
    this.#say(`${name} …`);
    try {
      const result = await Promise.race([work(context), limit, this.#cancelled.promise]);
      phase.status = 'passed';
      return result;
    } catch (error) {
      if (error instanceof Cancelled || error instanceof PhaseFailure) throw error;
      throw new PhaseFailure(name, plain(error.message), context.log);
    } finally {
      clearTimeout(timer);
      // Abandoned work can start nothing more.
      context.over = true;
      phase.seconds = Math.round((performance.now() - started) / 100) / 10;
      this.#say(`${name}: ${phase.status} in ${phase.seconds} s`);
      this.#verify?.();
    }
  }

  #context(phase) {
    const ledger = this.#ledger;
    const logs = this.#logs;
    const context = {
      over: false,
      log: null,
      start(name, command, args, options) {
        if (context.over) throw new Error(`the phase ${phase} is over`);
        const log = join(logs, `${phase}-${name}.log`);
        writeFileSync(log, '');
        context.log = log;
        return ledger.start(name, command, args, { ...options, log });
      },
      /** Runs a child to its end and returns its output; anything but exit code 0 is an error. */
      async run(name, command, args, options) {
        const entry = context.start(name, command, args, options);
        const end = await entry.exited;
        if (end.error) throw new Error(`${name} did not start: ${end.error.message}`);
        if (end.code !== 0)
          throw new Error(`${name} ended with ${end.signal ?? `exit code ${end.code}`}`);
        return readFileSync(entry.log, 'utf8');
      },
    };
    return context;
  }
}

function lastLines(file, count = 40) {
  if (!file || !existsSync(file)) return '';
  return plain(readFileSync(file, 'utf8')).trimEnd().split('\n').slice(-count).join('\n');
}

/**
 * One pass. Returns the result, or null when it was cancelled and nothing of it is left.
 * `cancelled` is { signal, promise }: the promise rejects with Cancelled on the first signal.
 */
export async function runJourney({ options, commit, output, temporary, tools, cancelled, say }) {
  const verify = guardOutput(output, options.volume);
  verify?.();
  const startedAt = new Date();
  const mark = randomBytes(8).toString('hex');
  const run =
    `${startedAt.toISOString().replace(/[-:]|\.\d+/g, '')}-${mark.slice(0, 6)}` +
    (options.breakStep ? `-broken-${options.breakStep}` : '');
  const home = mkdtempSync(join(temporary, RUN_PREFIX));
  const ledger = new ProcessLedger({
    recordPath: join(home, 'run.json'),
    record: { run, sha: commit.sha, startedAt: startedAt.toISOString(), runner: process.pid },
  });
  const phases = new Phases({
    ledger,
    limits: options.limits,
    logs: join(home, 'logs'),
    cancelled,
    say,
    verify,
  });
  const facts = { video: { status: 'none', reason: 'the browser did not start' }, database: null };
  const out = join(home, 'out');
  let failure = null;
  let staged = null;

  try {
    say(`run ${run} of commit ${commit.sha}`);
    say(`private directory ${home}`);
    makePrivateDirectories(home);
    ledger.startSampling();
    const npmCache = options.cold
      ? join(home, 'npm-cache')
      : join(homedir(), '.cache/clickmoji-shopper-journey/npm');
    try {
      await walkPhases({ home, out, mark, npmCache, commit, options, tools, phases, facts });
    } catch (error) {
      if (error instanceof Cancelled || error instanceof Refusal) throw error;
      failure = error;
    }
    // The server and the database are not needed any more; what survives is named at the end.
    await ledger.stopAll();
    verify?.();

    const walk = readWalk(out, phases, failure);
    if (walk.events.length) {
      try {
        facts.video = {
          status: 'made',
          ...(await phases.run('video', async (context) => {
            const shared = { context, tools, environments: facts.environments, out };
            await completeSnapshots({ ...shared, steps: walk.steps, frames: walk.frames });
            return makeVideo({
              ...shared,
              frames: walk.frames,
              endedAt: walk.endedAt,
              size: { width: PHONE.width * PHONE.scale, height: PHONE.height * PHONE.scale },
            });
          })),
        };
      } catch (error) {
        if (error instanceof Cancelled || error instanceof Refusal) throw error;
        facts.video = { status: 'failed', reason: firstLine(error) };
        failure ??= error;
      }
    } else if (failure) {
      facts.video.reason = `the run failed in the phase ${failure.phase} before the first step`;
    }

    if (cancelled.signal) throw new Cancelled();
    const network = readNetwork(home);
    const diagnosis = failure ? lastLines(failure.log) : '';
    staged = stage({ output, sha: commit.sha, run, out, video: facts.video, verify });
    const verdictBefore = verdictOf({ options, facts, failure, walk, network, cleanup: [] });
    let visualCheck = verdictBefore
      ? null
      : await optional(
          () =>
            prepareVisualCheck({
              home,
              out,
              tools,
              facts,
              steps: walk.steps,
              ledger,
              cancelled,
              say,
            }),
          (error) => lastLines(error.log, 1)
        );
    verify?.(staged.directory);
    const cleanup = await cleanUp(ledger, home);
    if (cancelled.signal) throw new Cancelled();
    verify?.(staged.directory);

    const result = buildResult({
      run,
      startedAt,
      commit,
      options,
      tools,
      facts,
      failure,
      walk,
      network,
      cleanup,
      phases: phases.done,
      ledger,
    });
    // The cleanup can still turn the run red; only a passed one has this directory.
    if (result.outcome !== 'passed') visualCheck = null;
    if (diagnosis) writeFileSync(join(staged.directory, 'diagnosis.txt'), `${diagnosis}\n`);
    writeFileSync(join(staged.directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    const report = join(staged.directory, 'result.md');
    writeFileSync(report, renderReport(result));
    // The result is complete. What follows is optional and is added only now; the longer report
    // is written beside the first one, so that there is always a whole one.
    if (visualCheck?.status === 'made') {
      const place = join(staged.directory, VISUAL_CHECK.directory);
      verify?.(staged.directory);
      visualCheck = await optional(
        () => addVisualCheck(visualCheck, place),
        () => {
          verify?.(staged.directory);
          rmSync(place, { recursive: true, force: true });
        }
      );
    }
    if (visualCheck) {
      verify?.(staged.directory);
      const next = `${report}.next`;
      const failed = await optional(
        () => {
          writeFileSync(next, renderReport(result, visualCheck));
          verify?.(staged.directory);
          renameSync(next, report);
        },
        () => {
          verify?.(staged.directory);
          rmSync(next, { force: true });
        }
      );
      // The first failure is the one to tell.
      if (failed && visualCheck.status === 'made') visualCheck.untold = failed.reason;
    }
    verify?.(staged.directory);
    renameSync(staged.directory, staged.final);
    return { ...result, visualCheck, directory: staged.final, diagnosis };
  } catch (error) {
    const cancelledRun = error instanceof Cancelled;
    if (cancelledRun) say(`${cancelled.signal}: stopping and removing this run`);
    const left = await cleanUp(ledger, home);
    // Never remove files on a replacement volume.
    if (staged && !(error instanceof Refusal)) {
      verify?.(staged.directory);
      unstage(staged);
    }
    if (left.length && error instanceof Refusal)
      throw new Refusal(`${error.message}; could not remove: ${left.join(', ')}`, { cause: error });
    if (left.length) throw new Error(`Could not remove: ${left.join(', ')}`, { cause: error });
    if (cancelledRun) return null;
    throw error;
  } finally {
    ledger.stopSampling();
  }
}

/**
 * All work that a passed run can do without goes through here. An error becomes a `failed` with its
 * first line; `after` tidies up or returns more words. Cancellation and storage loss are fatal.
 */
async function optional(work, after) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Cancelled || error instanceof Refusal) throw error;
    const more = after && (await optional(() => after(error)));
    const words = typeof more === 'string' && more ? ` (${more})` : '';
    return { status: 'failed', reason: firstLine(error) + words };
  }
}

/**
 * The frames for a model that looks at the screens. The own `Phases` keep this work out of the
 * phases in result.json, and its limit out of the options.
 */
function prepareVisualCheck({ home, out, tools, facts, steps, ledger, cancelled, say }) {
  const name = VISUAL_CHECK.directory;
  const work = new Phases({
    ledger,
    limits: { [name]: VISUAL_CHECK.seconds },
    logs: join(home, 'logs'),
    cancelled,
    say,
  });
  return work.run(name, (context) =>
    makeVisualCheck({
      ...{ context, tools, environments: facts.environments, video: facts.video, steps, out },
      workspace: join(home, 'workspace'),
      scratch: join(home, 'tmp', name),
      directory: join(home, name),
    })
  );
}

async function walkPhases({ home, out, mark, npmCache, commit, options, tools, phases, facts }) {
  const workspace = join(home, 'workspace');
  const guard = join(home, 'network-guard.cjs');
  copyFileSync(new URL('./network-guard.cjs', import.meta.url), guard);
  const environments = createEnvironments({
    run: home,
    path: tools.path,
    browsers: tools.browsers,
    npmCache,
    guard,
    secret: randomBytes(32).toString('hex'),
  });
  facts.environments = environments;

  await phases.run('workspace', async (context) => {
    const archive = join(home, 'commit.tar');
    await context.run(
      'git',
      tools.git,
      ['-C', commit.root, 'archive', '--format=tar', `--output=${archive}`, commit.sha],
      { env: { ...environments.tool(), ...gitEnvironment(tools.path) } }
    );
    await context.run('tar', tools.tar, ['-xf', archive, '-C', workspace], {
      env: environments.tool(),
    });
    rmSync(archive);
    const found = configurationFiles(readdirSync(workspace));
    if (found.length)
      throw new Error(`the commit contains local configuration: ${found.join(', ')}`);
  });

  const database = await phases.run('database', (context) =>
    startPostgres({ context, run: home, tools, environments })
  );
  facts.databasePort = database.port;

  const node = (context, name, args, env) =>
    context.run(name, tools.node, args, { cwd: workspace, env });

  await phases.run('install', async (context) => {
    await context.run('npm-ci', tools.npm, ['ci', '--prefer-offline'], {
      cwd: workspace,
      env: environments.install(database.url),
    });
    requireGuard(home, 'npm');
  });
  requireNothingRefused(home);

  const databaseEnvironment = environments.database(database.url);
  await phases.run('migrate', (context) =>
    node(
      context,
      'prisma',
      ['node_modules/prisma/build/index.js', 'migrate', 'deploy'],
      databaseEnvironment
    )
  );
  await phases.run('seed', (context) =>
    node(context, 'seed', ['tests/shopper-journey/seed.mjs', mark], databaseEnvironment)
  );
  await phases.run('build', (context) =>
    context.run('npm-build', tools.npm, ['run', 'build'], {
      cwd: workspace,
      env: environments.build(database.url),
    })
  );
  requireNothingRefused(home);
  const server = await phases.run('server', async (context) => {
    const started = await startServer({
      context,
      workspace,
      tools,
      environments,
      databaseUrl: database.url,
      categoryId: markCategoryId(mark),
    });
    requireGuard(home, 'next/dist/bin/next start');
    return started;
  });
  facts.origin = server.origin;
  facts.identity = server.identity;
  requireNothingRefused(home);

  await phases.run('walk', async (context) => {
    await node(
      context,
      'playwright',
      [
        'node_modules/@playwright/test/cli.js',
        ...['test', '--config', 'playwright.shopper-journey.config.ts'],
      ],
      environments.walk(database.url, server.origin, {
        origin: server.origin,
        mark,
        out,
        scratch: join(home, 'tmp', 'playwright'),
        refused: join(home, 'network', 'refused.jsonl'),
        breakStep: options.breakStep,
      })
    );
    requireGuard(home, '@playwright/test/cli.js');
    if (server.entry.ended) throw new Error('the application server ended during the walk');
  });
}

/** The guard writes one line per process; without it the network of a phase would be unknown. */
function requireGuard(home, program) {
  const loaded = readJsonLines(join(home, 'network', 'loaded.jsonl'));
  if (!loaded.some(({ argv }) => argv.join(' ').includes(program)))
    throw new Error(`the network guard was not loaded by ${program}`);
}

function readNetwork(home) {
  const read = (name) => [
    ...new Set(
      readJsonLines(join(home, 'network', `${name}.jsonl`)).map((line) => String(line.address))
    ),
  ];
  return { downloads: read('downloads'), refused: read('refused') };
}

function requireNothingRefused(home) {
  const { refused } = readNetwork(home);
  if (refused.length)
    throw new PhaseFailure('network', `refused connections outside the run: ${refused.join(', ')}`);
}

function readWalk(out, phases, failure) {
  const file = join(out, 'events.jsonl');
  const events = existsSync(file) ? readJsonLines(file) : [];
  const frames = events.filter((event) => event.type === 'frame');
  return {
    events,
    frames,
    endedAt: events.at(-1)?.at ?? 0,
    // At a time limit the scenario sees only a browser that disappears; the limit is the reason.
    steps: readSteps(
      events,
      failure?.message,
      failure?.timedOut ? `the ${failure.phase} ${failure.message}` : ''
    ),
    database: events.find((event) => event.type === 'database') ?? null,
    brokenRequests: events.filter((event) => event.type === 'broken-request').length,
  };
}

/** Copies the evidence next to its final place; it gets the final name when it is complete. */
function stage({ output, sha, run, out, video, verify }) {
  const parent = join(output, sha);
  const staged = { directory: join(parent, `.${run}.partial`), final: join(parent, run) };
  if (!verify) staged.firstCreated = mkdirSync(staged.directory, { recursive: true });
  try {
    if (verify) {
      const root = verify();
      const missing = [staged.directory];
      for (let path = parent; path !== root && !existsSync(path); path = dirname(path))
        missing.unshift(path);
      for (const path of missing) {
        verify(dirname(path));
        mkdirSync(path);
        staged.firstCreated ??= path;
      }
      verify(staged.directory);
    }
    // A recording that did not pass its checks could be a cut-off file; it is not evidence.
    const evidence = readdirSync(out).filter(
      (name) => name.endsWith('.png') || (video.status === 'made' && name === video.file)
    );
    for (const name of evidence) {
      verify?.(staged.directory);
      copyFileSync(join(out, name), join(staged.directory, name));
    }
  } catch (error) {
    if (error instanceof Refusal) throw error;
    if (verify) {
      verify();
      if (!staged.firstCreated) throw error;
    }
    unstage(staged);
    throw error;
  }
  return staged;
}

/** Removes an unfinished result and the parents that only this run made, if they are empty. */
function unstage({ directory, final, firstCreated }) {
  for (const path of [directory, final]) rmSync(path, { recursive: true, force: true });
  if (!firstCreated || firstCreated === directory) return;
  for (let path = dirname(directory); ; path = dirname(path)) {
    try {
      rmdirSync(path);
    } catch {
      return; // A neighbour already keeps a result here.
    }
    if (path === firstCreated) return;
  }
}

/** Ends the processes and removes the private directory. Returns what is still there. */
async function cleanUp(ledger, home) {
  const left = [];
  try {
    for (const { pid, command } of await ledger.stopAll()) left.push(`process ${pid} (${command})`);
  } catch (error) {
    left.push(`processes unknown (${firstLine(error)})`);
  }
  ledger.stopSampling();
  // With processes left, the directory with their list is the way to find them.
  if (left.length) return [...left, home];
  ledger.forgetRecord();
  try {
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    left.push(`${home} (${firstLine(error)})`);
  }
  if (!left.length && existsSync(home)) left.push(home);
  return left;
}

function verdictOf({ options, facts, failure, walk, network, cleanup }) {
  return judge({
    steps: walk.steps,
    phaseFailure: failure && { phase: failure.phase ?? 'preparation', reason: failure.message },
    cleanup,
    breakStep: options.breakStep,
    database: walk.database,
    video: facts.video,
    refused: network.refused,
  });
}

function buildResult(state) {
  const { run, startedAt, commit, options, tools, facts, walk, network, cleanup } = state;
  const { phases, ledger } = state;
  const { steps } = walk;
  const verdict = verdictOf(state);
  return {
    schema: RESULT_SCHEMA,
    run,
    sha: commit.sha,
    outcome: verdict ? 'failed' : 'passed',
    failure: verdict,
    negativeControl: options.breakStep && {
      step: options.breakStep,
      brokenRequests: walk.brokenRequests,
      noticed:
        walk.brokenRequests > 0 &&
        steps.find((step) => step.name === options.breakStep).status === 'failed',
    },
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    catalogue: 'synthetic',
    services: SERVICES,
    steps,
    database: walk.database
      ? {
          status: walk.database.status,
          evidence: walk.database.evidence,
          ...(walk.database.reason && { reason: plain(walk.database.reason) }),
        }
      : { status: 'not run' },
    video: facts.video,
    observations: { visitorNavigation: readObservations(walk.events) },
    network: { ...NETWORK_SCOPE, ...network },
    origin: facts.origin ?? null,
    databasePort: facts.databasePort ?? null,
    identity: facts.identity ?? null,
    phases,
    measurements: {
      dependencies: options.cold
        ? 'cold: npm ci with an empty package cache'
        : 'warm: npm ci from the package cache, checked against the lockfile',
      cpuSeconds: Math.round(ledger.cpuSeconds),
      peakMemoryMb: Math.round(ledger.peakRssKb / 1024),
      loadAtStart: Number(ledger.loadAtStart.toFixed(2)),
      peakLoad: Number(ledger.peakLoad.toFixed(2)),
      ...(ledger.samplingFailure && { incomplete: ledger.samplingFailure }),
    },
    versions: {
      ...tools.versions,
      playwright: PLAYWRIGHT.version,
      chromium: `headless shell, Playwright revision ${PLAYWRIGHT.chromiumHeadlessShell}`,
    },
    cleanup,
  };
}
