import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { firstLine } from './options.mjs';
import { STEPS, VISUAL_CHECK } from './plan.mjs';

/** The times of the selected frames, in seconds, from what the filter `metadata=print` writes. */
export function readFrameTimes(text) {
  return [...text.matchAll(/^frame:(\d+)\s.*$/gm)].map(([line, number], index) => {
    const time = Number(/\spts_time:(\S+)/.exec(line)?.[1]);
    if (Number(number) !== index || !Number.isFinite(time))
      throw new Error(`ffmpeg wrote an unreadable line about a frame: ${line}`);
    return time;
  });
}

/**
 * All pictures in the order of time, numbered from 1. A snapshot closes its step: at an equal time
 * the frame of the recording comes first. What the recording shows after the last snapshot is kept
 * and belongs to no step.
 */
export function orderPictures(frames, steps) {
  const pictures = [
    ...frames.map(({ file, at }) => ({ file, at, step: null })),
    ...steps.map(({ name, snapshot, video }) => ({ file: snapshot, at: video.to, step: name })),
  ].sort((a, b) => a.at - b.at || Number(a.step !== null) - Number(b.step !== null));
  const closed = pictures.flatMap(({ step }) => step ?? []);
  if (closed.join() !== STEPS.join())
    throw new Error(`the snapshots are not in the order of the steps: ${closed.join(', ')}`);
  // Names of one length, so that a list of files is in the same order.
  const width = Math.max(2, String(pictures.length).length);
  return pictures.map((picture, index) => ({
    ...picture,
    number: index + 1,
    name: `${String(index + 1).padStart(width, '0')}.png`,
  }));
}

/** The values of the template: how many pictures, their times, and the range of every step. */
export function describePictures(pictures) {
  const values = {
    count: String(pictures.length),
    frames: pictures.map(({ number, at }) => `- ${number}: ${at.toFixed(2)} s`).join('\n'),
  };
  let first = 1;
  for (const { number, step } of pictures) {
    if (!step) continue;
    values[step] = `${first}–${number}`;
    first = number + 1;
  }
  return values;
}

/** Fills `{{name}}`. A place without a value and a value without a place are both errors. */
export function fillTemplate(template, values) {
  const unused = new Set(Object.keys(values));
  const place = /\{\{([\w-]+)\}\}/g;
  const damaged = /\{\{.*|.*\}\}/.exec(template.replace(place, ''));
  if (damaged) throw new Error(`the template has a damaged placeholder: ${damaged[0]}`);
  const text = template.replace(place, (_, name) => {
    if (!Object.hasOwn(values, name))
      throw new Error(`the template asks for an unknown {{${name}}}`);
    unused.delete(name);
    return values[name];
  });
  if (unused.size) throw new Error(`the template has no place for ${[...unused].join(', ')}`);
  return text;
}

/**
 * Makes the frames and the filled task in `directory`. `workspace` holds the files of the tested
 * commit, and both documents come from there. Nothing is sent anywhere. The files are returned in
 * memory: the private directory is gone when the result is ready to take them.
 */
export async function makeVisualCheck({
  context,
  tools,
  environments,
  workspace,
  out,
  video,
  steps,
  scratch,
  directory,
}) {
  const read = (file) => readFileSync(join(workspace, file), 'utf8');
  const template = read(VISUAL_CHECK.template);
  const map = read(VISUAL_CHECK.map).trimEnd();
  for (const path of [scratch, directory]) mkdirSync(path);
  const ffmpeg = (name, args) =>
    context.run(
      name,
      tools.ffmpeg,
      ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args],
      { cwd: scratch, env: environments.tool() }
    );

  // The change is measured in the full picture. The times go to a file of their own, so that the log
  // holds nothing but complaints.
  const scale = `scale=${VISUAL_CHECK.width}:-2`;
  const list = 'times.txt';
  await ffmpeg('frames', [
    ...['-i', join(out, video.file)],
    ...['-vf', `select='gt(scene,${VISUAL_CHECK.change})',metadata=print:file=${list},${scale}`],
    ...['-fps_mode', 'vfr', '%06d.png'],
  ]);
  const files = readdirSync(scratch)
    .filter((name) => name.endsWith('.png'))
    .sort();
  // ffmpeg makes the list also when no frame was selected.
  const times = readFrameTimes(readFileSync(join(scratch, list), 'utf8'));
  if (files.length !== times.length)
    throw new Error(`ffmpeg wrote ${files.length} frames and ${times.length} times`);
  for (const { snapshot } of steps)
    await ffmpeg(`scale-${snapshot}`, [
      ...['-i', join(out, snapshot), '-vf', scale],
      ...['-frames:v', '1', '-update', '1', snapshot],
    ]);

  const pictures = orderPictures(
    files.map((file, index) => ({ file, at: times[index] })),
    steps
  );
  for (const { file, name } of pictures) renameSync(join(scratch, file), join(directory, name));
  const values = { ...describePictures(pictures), 'screen-map': map };
  writeFileSync(join(directory, 'prompt.md'), fillTemplate(template, values));
  const names = [...pictures.map(({ name }) => name), 'prompt.md'];
  return {
    status: 'made',
    pictures: pictures.length,
    files: names.map((name) => [name, readFileSync(join(directory, name))]),
  };
}

/**
 * Writes the finished files into the result: all of them or, with a reason, none. Everything that a
 * result has to hold is already there.
 */
export function addVisualCheck({ pictures, files }, target) {
  const place = join(target, VISUAL_CHECK.directory);
  try {
    mkdirSync(place);
    for (const [name, bytes] of files) writeFileSync(join(place, name), bytes);
    return { status: 'made', pictures };
  } catch (error) {
    rmSync(place, { recursive: true, force: true });
    return { status: 'failed', reason: firstLine(error) };
  }
}

export function describeVisualCheck({ status, pictures, reason }) {
  return status === 'made'
    ? `${pictures} frames and prompt.md in ${VISUAL_CHECK.directory}/`
    : `not made: ${reason}`;
}
