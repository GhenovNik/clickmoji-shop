import { NETWORK_SCOPE, SERVICES, STEPS } from './plan.mjs';
import { describeObservation } from './visitor-navigation.mjs';
import { describeVisualCheck } from './visual-check.mjs';

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
export const plain = (text) => String(text).replace(ANSI, '');

/**
 * The state of every step from the notes of the scenario. A step that started and never ended is a
 * failed one: the browser or the scenario broke in the middle of it. `interruption` says why the run
 * itself ended the scenario; it comes before what the failed step noticed of that.
 */
export function readSteps(
  events,
  unfinishedReason = 'the scenario ended in the middle of it',
  interruption = ''
) {
  const notes = events.filter((event) => event.type === 'step');
  const unknown = notes.find((event) => !STEPS.includes(event.step));
  if (unknown) throw new Error(`The scenario reports an unknown step: ${unknown.step}`);
  const start = events.find((event) => event.type === 'frame')?.at;
  const seconds = (at) =>
    start === undefined ? null : Math.max(0, Math.round((at - start) / 100) / 10);
  let open = true;
  return STEPS.map((name) => {
    const started = notes.find((event) => event.step === name && event.status === 'started');
    const ended = notes.find((event) => event.step === name && event.status !== 'started');
    if (!started) {
      open = false;
      return { name, status: 'not run' };
    }
    if (!open) throw new Error(`The scenario reports ${name} after a step that did not run`);
    const passed = ended?.status === 'passed';
    if (!passed) open = false;
    return {
      name,
      status: passed ? 'passed' : 'failed',
      ...(!passed && {
        reason: [interruption, plain(ended?.reason ?? (interruption ? '' : unfinishedReason))]
          .filter(Boolean)
          .join('\n'),
      }),
      ...(ended?.snapshot && { snapshot: ended.snapshot }),
      ...(ended?.evidence && { evidence: ended.evidence }),
      video: { from: seconds(started.at), to: ended ? seconds(ended.at) : null },
    };
  });
}

/**
 * The verdict: passed only when everything that has to exist exists. The first broken thing is
 * named, a step before its consequences.
 */
export function judge({ steps, phaseFailure, database, video, refused, cleanup, breakStep }) {
  const failedStep = steps.find((step) => step.status === 'failed');
  if (failedStep) return { step: failedStep.name, reason: failedStep.reason };
  if (phaseFailure) return phaseFailure;
  if (refused.length)
    return {
      phase: 'network',
      reason: `refused connections outside the run: ${[...new Set(refused)].join(', ')}`,
    };
  const missing = steps.find((step) => step.status !== 'passed' || !step.snapshot);
  if (missing) return { step: missing.name, reason: `${missing.status}, without a full record` };
  if (database?.status !== 'passed')
    return { phase: 'database check', reason: database?.reason ?? 'the check did not run' };
  if (video?.status !== 'made')
    return { phase: 'video', reason: video?.reason ?? 'there is no recording' };
  if (cleanup.length) return { phase: 'cleanup', reason: `still there: ${cleanup.join(', ')}` };
  if (breakStep)
    return { step: breakStep, reason: 'its request was broken and the pass did not notice' };
  return null;
}

const minutes = (seconds) => {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};

export function describeFailure(failure) {
  const place = failure.step ? `step ${failure.step}` : `phase ${failure.phase}`;
  return `${place}: ${failure.reason.split('\n')[0]}`;
}

/**
 * The step list for a person; result.json holds the same facts. Only `visualCheck` stands here
 * alone: it is not a part of the result.
 */
export function renderReport(result, visualCheck = null) {
  const lines = [`# Shopper journey: ${result.outcome}`, ''];
  if (result.failure) lines.push(`**Failed at ${describeFailure(result.failure)}**`, '');
  if (result.negativeControl)
    lines.push(
      `Negative control: the request of the step \`${result.negativeControl.step}\` was broken on ` +
        `purpose (${result.negativeControl.brokenRequests} requests). ` +
        `The step noticed: ${result.negativeControl.noticed ? 'yes' : 'NO'}.`,
      ''
    );
  lines.push(
    `- Commit: \`${result.sha}\``,
    `- Run: \`${result.run}\`, started ${result.startedAt}`,
    `- Catalogue: ${result.catalogue}`,
    `- Recording: ${
      result.video.status === 'made'
        ? `[${result.video.file}](${result.video.file}), ${minutes(result.video.seconds)}, ${result.video.width}x${result.video.height}`
        : `none: ${result.video.reason}`
    }`,
    `- Database check: ${result.database.status}`,
    ...(visualCheck ? [`- Visual check: ${describeVisualCheck(visualCheck)}`] : []),
    '',
    '| Step | Result | In the recording | Snapshot |',
    '| --- | --- | --- | --- |'
  );
  for (const step of result.steps) {
    const place =
      typeof step.video?.from === 'number'
        ? `${minutes(step.video.from)}–${step.video.to === null ? '' : minutes(step.video.to)}`
        : '';
    lines.push(
      `| ${step.name} | ${step.status} | ${place} | ${step.snapshot ? `[${step.snapshot}](${step.snapshot})` : ''} |`
    );
  }
  if (result.failure)
    lines.push(
      '',
      '## Reason',
      '',
      '```text',
      result.failure.reason.replaceAll('```', "'''"),
      '```'
    );
  const observations = result.observations?.visitorNavigation ?? [];
  lines.push(
    '',
    "## The visitor's navigation in front of the signed-in shopper",
    '',
    'An observation after each reload; it does not change the result.',
    '',
    ...observations.map((observation) => `- ${describeObservation(observation)}`),
    ...(observations.length ? [] : ['- not recorded'])
  );
  lines.push('', '## External services', '');
  for (const [name, state] of Object.entries(SERVICES)) lines.push(`- ${name}: ${state}`);
  const listed = (addresses) => addresses.join(', ') || 'none among the observed';
  lines.push(
    '',
    '## Connections',
    '',
    `- observed: ${NETWORK_SCOPE.observed}`,
    `- not observed: ${NETWORK_SCOPE.notObserved}`,
    `- permitted downloads: ${listed(result.network.downloads)}`,
    `- refused connections: ${listed(result.network.refused)}`,
    '',
    '## Measurements',
    '',
    '| Phase | Result | Seconds |',
    '| --- | --- | --- |'
  );
  for (const phase of result.phases)
    lines.push(`| ${phase.name} | ${phase.status} | ${phase.seconds} |`);
  const { measurements } = result;
  lines.push(
    '',
    `- Dependencies: ${measurements.dependencies}`,
    `- CPU time of the run's own processes: ${measurements.cpuSeconds} s (sampled every second, so a little less than the truth)`,
    `- Peak memory of the run's own processes: ${measurements.peakMemoryMb} MB (sum of resident sizes; shared pages count more than once)`,
    `- Load average of the machine, background only: ${measurements.loadAtStart} at the start, ${measurements.peakLoad} at most`
  );
  for (const [name, version] of Object.entries(result.versions))
    lines.push(`- ${name}: ${version}`);
  lines.push('', `Left behind: ${result.cleanup.length ? result.cleanup.join(', ') : 'nothing'}`);
  return `${lines.join('\n')}\n`;
}
