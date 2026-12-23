import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstLine } from './options.mjs';
import { RESULT_SCHEMA, snapshotName, STEPS, VIDEO_FILE } from './plan.mjs';
import { describeFailure } from './report.mjs';

class NotGreen extends Error {}

const must = (condition, problem) => {
  if (!condition) throw new NotGreen(problem);
};

/**
 * Judges a finished result by its files alone. An exit code of the pass is not enough: npm can end
 * with 0 without having started it. `problem` is the first thing that is wrong, or null.
 */
export function checkResult({ output, sha }) {
  try {
    const { directory, run } = onlyRun(output, sha);
    checkFacts(readFacts(directory), { sha, run });
    for (const name of [VIDEO_FILE, ...STEPS.map(snapshotName)]) requireFile(directory, name);
    return { problem: null, directory };
  } catch (error) {
    if (error instanceof NotGreen) return { problem: error.message, directory: null };
    throw error;
  }
}

/** The entries of a directory; null when it does not exist. */
function entriesOf(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new NotGreen(`${directory} cannot be read: ${firstLine(error)}`);
  }
}

function onlyRun(output, sha) {
  const place = join(output, sha);
  const entries = entriesOf(place) ?? [];
  if (!entries.length) {
    const others = (entriesOf(output) ?? [])
      .map(({ name }) => name)
      .filter((name) => name !== sha && /^[0-9a-f]{40,64}$/.test(name));
    throw new NotGreen(
      `there is no result for the commit ${sha} in ${output}` +
        (others.length ? `, only for ${others.join(', ')}` : '')
    );
  }
  const unfinished = entries.find(({ name }) => name.endsWith('.partial'));
  must(!unfinished, `the run ${unfinished?.name} is unfinished`);
  const names = entries.map(({ name }) => name);
  must(
    entries.length === 1,
    `${place} has ${entries.length} entries instead of one run: ${names.join(', ')}`
  );
  const directory = join(place, names[0]);
  must(entries[0].isDirectory(), `${directory} is not a directory`);
  return { directory, run: names[0] };
}

/** An ordinary file with something in it. A link or a pipe is not evidence of this run. */
function requireFile(directory, name) {
  let found;
  try {
    found = lstatSync(join(directory, name), { throwIfNoEntry: false });
  } catch (error) {
    throw new NotGreen(`${name} cannot be read: ${firstLine(error)}`);
  }
  must(found, `${name} is missing`);
  must(found.isFile(), `${name} is not a file`);
  must(found.size > 0, `${name} is empty`);
}

function readFacts(directory) {
  requireFile(directory, 'result.json');
  let facts;
  try {
    facts = JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8'));
  } catch (error) {
    throw new NotGreen(`result.json cannot be read: ${firstLine(error)}`);
  }
  must(
    facts !== null && typeof facts === 'object' && !Array.isArray(facts),
    'result.json does not hold a result'
  );
  return facts;
}

const isEmptyList = (value) => Array.isArray(value) && value.length === 0;
const shown = (value) => (value === undefined ? 'missing' : JSON.stringify(value));

/** Every fact has to be there and right; a missing one never counts as a good one. */
function checkFacts(facts, { sha, run }) {
  must(
    facts.schema === RESULT_SCHEMA,
    `the schema of result.json is ${shown(facts.schema)}, not ${RESULT_SCHEMA}`
  );
  must(facts.sha === sha, `result.json is of another commit: ${shown(facts.sha)}`);
  must(facts.run === run, `result.json is of another run: ${shown(facts.run)}`);
  must(
    facts.negativeControl === null,
    `the run is a negative control: ${shown(facts.negativeControl)}`
  );
  if (typeof facts.failure?.reason === 'string')
    throw new NotGreen(`the run failed at ${describeFailure(facts.failure)}`);
  must(facts.outcome === 'passed', `the outcome of the run is ${shown(facts.outcome)}`);
  must(facts.failure === null, `the failure of the run is ${shown(facts.failure)}`);
  checkSteps(facts.steps);
  must(
    facts.database?.status === 'passed',
    `the database check is ${shown(facts.database?.status)}`
  );
  must(
    isEmptyList(facts.network?.refused),
    `refused connections: ${shown(facts.network?.refused)}`
  );
  must(isEmptyList(facts.cleanup), `left behind: ${shown(facts.cleanup)}`);
  must(
    facts.video?.status === 'made' && facts.video.file === VIDEO_FILE,
    `the recording is ${shown(facts.video)}`
  );
}

function checkSteps(steps) {
  must(Array.isArray(steps), `the steps of the run are ${shown(steps)}`);
  for (const step of steps)
    must(STEPS.includes(step?.name), `result.json has an unknown step: ${shown(step)}`);
  for (const name of STEPS) {
    const found = steps.filter((step) => step?.name === name);
    must(found.length === 1, `result.json has the step ${name} ${found.length} times`);
    const [step] = found;
    must(step.status === 'passed', `the step ${name} is ${shown(step.status)}`);
    must(
      step.snapshot === snapshotName(name),
      `the snapshot of the step ${name} is ${shown(step.snapshot)}`
    );
  }
}
