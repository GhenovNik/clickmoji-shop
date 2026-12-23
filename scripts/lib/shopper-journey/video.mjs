import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STEPS } from './plan.mjs';

/** Reads JSON lines; a damaged line is an error, never a skipped one. */
export function readJsonLines(file) {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new Error(`${file}: line ${index + 1} is not JSON`);
      }
    });
}

/** A frame that is this much older than one before it means that somebody set the clock back. */
const MAX_LATE_MS = 1000;

/**
 * The frames in the order in which they were on the screen. On a slow machine Chromium sometimes
 * delivers a frame after the next one: measured, by one or two refreshes of the display. The time
 * in the frame is right then, and the order of arrival would leave an old picture on the screen.
 */
export function shownFrames(frames) {
  let latest = -Infinity;
  frames.forEach(({ file, at }, index) => {
    if (!/^\d+\.jpg$/.test(file) || !Number.isFinite(at))
      throw new Error(`frame ${index + 1} has no usable name or time`);
    if (latest - at > MAX_LATE_MS)
      throw new Error(`the time of frame ${index + 1} is ${Math.round(latest - at)} ms too early`);
    latest = Math.max(latest, at);
  });
  const ordered = [...frames].sort((a, b) => a.at - b.at);
  // Of two frames with the same time only the later one can be seen.
  return ordered.filter(({ at }, index) => at !== ordered[index + 1]?.at);
}

/**
 * The browser sends a frame only when the page changes, so every frame is shown until the next one,
 * and the last one until the recording ended.
 */
export function frameScript(frames, endedAt) {
  if (!frames.length) throw new Error('the browser recorded no frame');
  const lines = ['ffconcat version 1.0'];
  const shown = shownFrames(frames);
  shown.forEach(({ file, at }, index) => {
    const next = shown[index + 1]?.at ?? Math.max(endedAt, at + 1000);
    lines.push(`file '${file}'`, `duration ${((next - at) / 1000).toFixed(6)}`);
  });
  // ffmpeg ignores the duration of the last entry unless the file is named once more.
  lines.push(`file '${shown.at(-1).file}'`);
  return `${lines.join('\n')}\n`;
}

/** The order of the top-level boxes of an MP4 file. */
export function topLevelBoxes(bytes) {
  const boxes = [];
  for (let at = 0; at < bytes.length;) {
    if (at + 8 > bytes.length) throw new Error('the MP4 file is cut off');
    let size = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    if (size === 1) size = Number(bytes.readBigUInt64BE(at + 8));
    if (size === 0) size = bytes.length - at;
    if (size < 8 || at + size > bytes.length) throw new Error('the MP4 file is cut off');
    boxes.push(type);
    at += size;
  }
  return boxes;
}

/** Every property an iPhone needs; throws with the first one that does not hold. */
export function checkProbe(probe, expectedSeconds) {
  const streams = probe.streams ?? [];
  const [video] = streams;
  if (streams.length !== 1 || video.codec_type !== 'video')
    throw new Error('the MP4 does not have exactly one video stream');
  if (video.codec_name !== 'h264') throw new Error(`the codec is ${video.codec_name}, not h264`);
  if (video.pix_fmt !== 'yuv420p')
    throw new Error(`the pixel format is ${video.pix_fmt}, not yuv420p`);
  if (!(video.width > 0 && video.height > 0) || video.width % 2 || video.height % 2)
    throw new Error(`the size ${video.width}x${video.height} is not even`);
  const seconds = Number(probe.format?.duration);
  if (!(Math.abs(seconds - expectedSeconds) <= 0.5))
    throw new Error(`the video lasts ${seconds} s instead of ${expectedSeconds.toFixed(1)} s`);
  return {
    codec: video.codec_name,
    profile: video.profile,
    pixelFormat: video.pix_fmt,
    width: video.width,
    height: video.height,
    seconds,
  };
}

/**
 * A browser that broke or was ended cannot make the snapshot of the failed step. The last recorded
 * frame shows the same screen, so it takes the place of the snapshot.
 */
export async function completeSnapshots({ context, tools, environments, out, steps, frames }) {
  const failed = steps.find((step) => step.status === 'failed');
  if (!failed || failed.snapshot || !frames.length) return;
  const snapshot = `${STEPS.indexOf(failed.name) + 1}-${failed.name}.png`;
  await context.run(
    'snapshot',
    tools.ffmpeg,
    [
      ...['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'],
      ...[
        '-i',
        join(out, 'frames', shownFrames(frames).at(-1).file),
        '-frames:v',
        '1',
        '-update',
        '1',
      ],
      join(out, snapshot),
    ],
    { env: environments.tool() }
  );
  failed.snapshot = snapshot;
}

/** Turns the frames into the MP4 and checks the file itself: format, box order, a full decode. */
export async function makeVideo({ context, tools, environments, out, frames, endedAt, size }) {
  const list = join(out, 'frames', 'frames.ffconcat');
  const file = join(out, 'journey.mp4');
  writeFileSync(list, frameScript(frames, endedAt));
  const env = environments.tool();
  const shown = shownFrames(frames);
  const seconds = (Math.max(endedAt, shown.at(-1).at + 1000) - shown[0].at) / 1000;
  await context.run(
    'ffmpeg',
    tools.ffmpeg,
    [
      ...['-hide_banner', '-nostdin', '-loglevel', 'error', '-y'],
      ...['-f', 'concat', '-safe', '0', '-i', list],
      '-vf',
      `fps=30,scale=${size.width}:${size.height}:flags=lanczos:in_range=full:out_range=tv` +
        ':in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p',
      ...['-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-profile:v', 'high'],
      ...['-color_range', 'tv', '-colorspace', 'bt709'],
      ...['-color_primaries', 'bt709', '-color_trc', 'bt709'],
      ...['-t', seconds.toFixed(3), '-movflags', '+faststart', '-an', file],
    ],
    { env }
  );
  const probe = JSON.parse(
    await context.run(
      'ffprobe',
      tools.ffprobe,
      ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
      { env }
    )
  );
  const boxes = topLevelBoxes(readFileSync(file));
  if (!boxes.includes('moov') || boxes.indexOf('moov') > boxes.indexOf('mdat'))
    throw new Error('the MP4 cannot start before it is loaded: moov is not before mdat');
  const complaints = await context.run(
    'decode',
    tools.ffmpeg,
    ['-hide_banner', '-nostdin', '-v', 'error', '-i', file, '-f', 'null', '-'],
    { env }
  );
  if (complaints.trim()) throw new Error(`the MP4 does not decode cleanly: ${complaints.trim()}`);
  return { file: 'journey.mp4', ...checkProbe(probe, seconds), boxes, frames: frames.length };
}
