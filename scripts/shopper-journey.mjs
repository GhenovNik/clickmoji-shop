// npm run shopper-journey: one command walks the shopper's path and brings a recording (AGE-2024).
// Only Node built-ins here: it also works in a clean clone without node_modules.
import { constants } from 'node:os';
import { checkResult } from './lib/shopper-journey/check.mjs';
import {
  checkOutput,
  parseOptions,
  readCommit,
  Refusal,
  temporaryRoot,
  USAGE,
} from './lib/shopper-journey/options.mjs';
import { describeFailure } from './lib/shopper-journey/report.mjs';
import { Cancelled, runJourney } from './lib/shopper-journey/run.mjs';
import { findTools } from './lib/shopper-journey/tools.mjs';
import { describeVisualCheck } from './lib/shopper-journey/visual-check.mjs';

// A closed terminal or pipe must not end the run before it has cleaned up.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
const say = (text) => process.stdout.write(`[journey] ${text}\n`);

const cancelled = { signal: null };
cancelled.promise = new Promise((_, reject) => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'])
    // The handlers stay for the whole life of the process: later signals change nothing.
    process.on(signal, () => {
      if (cancelled.signal) return;
      cancelled.signal = signal;
      reject(new Cancelled());
    });
});
cancelled.promise.catch(() => {});

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (process.platform === 'win32') throw new Refusal('The pass runs on macOS and Linux only');
  const commit = readCommit(process.cwd());
  if (options.check) {
    const { problem, directory } = checkResult({ output: options.output, sha: commit.sha });
    say(problem === null ? `GREEN ${commit.sha} ${directory}` : `NOT GREEN: ${problem}`);
    return problem === null ? 0 : 1;
  }
  const output = checkOutput(options.output, commit.root, commit.sha);
  const tools = findTools({ root: commit.root });
  const temporary = temporaryRoot();
  const result = await runJourney({ options, commit, output, temporary, tools, cancelled, say });
  if (!result) {
    say(`cancelled by ${cancelled.signal}; nothing of this run is left`);
    return 128 + constants.signals[cancelled.signal];
  }
  for (const step of result.steps) say(`${step.status.padEnd(7)} ${step.name}`);
  say(`result ${result.directory}`);
  if (result.negativeControl)
    say(
      `negative control: ${result.negativeControl.step} was broken on purpose, noticed: ${result.negativeControl.noticed ? 'yes' : 'NO'}`
    );
  if (result.visualCheck) say(`visual check: ${describeVisualCheck(result.visualCheck)}`);
  if (!result.failure) {
    say(`PASSED ${result.sha}`);
    return 0;
  }
  if (result.diagnosis) process.stdout.write(`${result.diagnosis}\n`);
  say(`FAILED at ${describeFailure(result.failure)}`);
  return 1;
}

let code;
try {
  code = await main();
} catch (error) {
  const refused = error instanceof Refusal;
  process.stderr.write(`[journey] ${refused ? error.message : (error.stack ?? error)}\n`);
  code = refused ? 2 : 1;
}
process.exit(code);
