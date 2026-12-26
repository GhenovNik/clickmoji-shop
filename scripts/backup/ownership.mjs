// How a container is proven to be ours. A name proves nothing: anybody can take it, and `docker rm -f -v` of
// somebody else's container takes its data too. So every container is made with a label that holds a random
// number of its own, known before the request is sent. It is looked for by that label, the label of the full
// id is read back, and only that id is removed. No proof: nothing is removed.
//
// Used by the backup (docker.mjs) and by the containers of the tests (test/containers.mjs).
import crypto from 'node:crypto';

export const OWNER_LABEL = 'clickmoji.owner';
export const OWNER_NUMBER = /^[0-9a-f]{32}$/;
export const FULL_ID = /^[0-9a-f]{64}$/;

export const ownerNumber = () => crypto.randomBytes(16).toString('hex');
export const ownerArgs = (number) => ['--label', `${OWNER_LABEL}=${number}`];

const listArgs = (filter) => ['ps', '-a', '--no-trunc', '--filter', filter, '--format', '{{.ID}}'];
export const listOwnedArgs = (number) => listArgs(`label=${OWNER_LABEL}=${number}`);
export const listNamedArgs = (name) => listArgs(`name=^${name}$`);
export const listIdArgs = (id) => listArgs(`id=${id}`);

// The full ids of a listing, or null when it holds anything else.
export function parseIds(stdout) {
  const ids = stdout.split('\n').filter(Boolean);
  return ids.every((id) => FULL_ID.test(id)) ? ids : null;
}

// The answer is the id and the number, the number empty when the container has no such label.
export const readOwnerArgs = (id) => [
  'inspect',
  '--type',
  'container',
  '--format',
  `{{.Id}} {{index .Config.Labels "${OWNER_LABEL}"}}`,
  id,
];
export const provesOwner = (stdout, id, number) =>
  FULL_ID.test(id) && OWNER_NUMBER.test(number) && stdout.trim() === `${id} ${number}`;

// `-v` takes the anonymous volume of the PostgreSQL image too. `--rm` does so by itself only for a
// container that has run to its end, not when it was only created or this command comes first.
// Docker removes no named volume with it. Only for an id whose number was read back.
export const removeArgs = (id) => ['rm', '-f', '-v', id];
