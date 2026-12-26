// Starting and removing a container of a test, for the tests of the backup and for scripts/test-*-postgres.ts
// (through scripts/lib/disposable-postgres.ts). A test owns only what is proven to be its own: a full id whose
// label holds the number that this start has made (../ownership.mjs). Every command and the removal use the id.
// The name proves nothing: it may be in use by somebody else, and a run that failed or whose answer was lost
// may or may not have made it.
import { spawnSync } from 'node:child_process';
import {
  FULL_ID,
  listIdArgs,
  listOwnedArgs,
  ownerArgs,
  ownerNumber,
  parseIds,
  provesOwner,
  readOwnerArgs,
  removeArgs,
} from '../ownership.mjs';

// After a start without an answer: how often the daemon is asked for the container, and how long between.
const LOOKS = 3;
const LOOK_MS = 250;
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOOK_MS);

const client = ({ bin = 'docker', env = process.env } = {}) => {
  return (argv) => spawnSync(bin, argv, { env, encoding: 'utf8' });
};
const why = ({ stderr, error, signal }) => (stderr || error?.message || signal || '').trim();
const idsOf = (result) => (result.status === 0 ? parseIds(result.stdout) : null);

/**
 * Removes the container `id` with its anonymous volumes, never a named one, when its label holds `number`.
 * Done when it is gone, by this or by itself. Throws when it is not proven ours or may still be there.
 * @param {{ id: string, number: string, name: string }} container
 * @param {{ bin?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function removeOwned({ id, number, name }, options) {
  const docker = client(options);
  const gone = () => idsOf(docker(listIdArgs(id)))?.length === 0;
  const label = docker(readOwnerArgs(id));
  if (label.status !== 0) {
    if (gone()) return;
    throw new Error(`the container ${id} named ${name} was not removed: ${why(label)}`);
  }
  if (!provesOwner(label.stdout, id, number)) {
    throw new Error(`the container ${id} named ${name} was not removed: it is not proven ours`);
  }
  const removed = docker(removeArgs(id));
  if (removed.status !== 0 && !gone()) {
    throw new Error(`the container ${id} named ${name} was not removed: ${why(removed)}`);
  }
}

/**
 * Looks for the container of `number` by its label and removes it as removeOwned() does. Returns whether there
 * was one. Throws when there is more than one or the daemon does not answer.
 * @param {{ number: string, name: string }} container
 * @param {{ bin?: string, env?: NodeJS.ProcessEnv }} [options]
 */
export function removeByNumber({ number, name }, options) {
  const ids = idsOf(client(options)(listOwnedArgs(number)));
  if (!ids) throw new Error(`docker did not say whether there is a container named ${name}`);
  if (ids.length > 1) {
    throw new Error(`nothing was removed: ${ids.length} containers have the label of ${name}`);
  }
  if (ids.length === 1) removeOwned({ id: ids[0], number, name }, options);
  return ids.length === 1;
}

/**
 * `args` are the options, the image and its command. remove() works once, and throws when the container may
 * still be there. A start without a success and a full id throws. What it made after all is looked for by the
 * label and removed; when nothing is found, nothing is removed and the error tells what may be left.
 * @param {string} name
 * @param {string[]} args
 * @param {{ bin?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ id: string, number: string, remove: () => void }}
 */
export function startContainer(name, args, options) {
  const number = ownerNumber();
  const docker = client(options);
  const started = docker(['run', '-d', '--rm', '--name', name, ...ownerArgs(number), ...args]);
  const id = (started.stdout ?? '').trim();
  if (started.status !== 0 || !FULL_ID.test(id)) {
    const failed = `docker run did not prove that it made a container`;
    let left = `nothing was removed, and one named ${name} may be left`;
    try {
      for (let look = 0; look < LOOKS; look += 1) {
        if (look > 0) pause();
        if (!removeByNumber({ number, name }, options)) continue;
        left = `the one that it made, named ${name}, was removed`;
        break;
      }
    } catch (error) {
      left = `one named ${name} may be left: ${error.message}`;
    }
    throw new Error(`${failed}; ${left}: ${why(started)}`);
  }
  let removed = false;
  const remove = () => {
    if (removed) return;
    removeOwned({ id, number, name }, options);
    removed = true;
  };
  return { id, number, remove };
}
