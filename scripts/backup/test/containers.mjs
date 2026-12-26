// Starting and removing a container of a test. A test owns only what `docker run -d` has said that it made:
// a success and the full id. Then every command and the removal use the id. The name proves nothing: it may be
// in use by somebody else, and a run that failed or whose answer was lost may or may not have made it.
import { spawnSync } from 'node:child_process';

const FULL_ID = /^[0-9a-f]{64}$/;

// The removal takes the anonymous volume with the data of the server too, never a named one.
// `args` are the options, the image and its command. Returns { id, remove }. remove() works once, and
// throws when the container may still be there.
export function startContainer(name, args, { bin = 'docker', env = process.env } = {}) {
  const docker = (argv) => spawnSync(bin, argv, { env, encoding: 'utf8' });
  const started = docker(['run', '-d', '--rm', '--name', name, ...args]);
  const id = (started.stdout ?? '').trim();
  if (started.status !== 0 || !FULL_ID.test(id)) {
    throw new Error(
      `docker run did not prove that it made a container; nothing was removed, and one named ${name} may be left: ${started.stderr ?? started.error?.message}`
    );
  }
  let removed = false;
  const remove = () => {
    if (removed) return;
    const result = docker(['rm', '-f', '-v', id]);
    if (result.status !== 0) {
      throw new Error(`the container ${id} named ${name} was not removed: ${result.stderr}`);
    }
    removed = true;
  };
  return { id, remove };
}
