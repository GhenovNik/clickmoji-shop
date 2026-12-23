import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { delay } from './processes.mjs';

export function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Starts a server on a free loopback port. Another process may take the port between the choice and
 * the start; then the server itself says so and the next port is tried. An answer on the port is
 * never enough: `launch` watches the child it started.
 */
export async function startOnFreePort({ name, launch, pickPort = freePort, attempts = 5 }) {
  const taken = [];
  while (taken.length < attempts) {
    const port = await pickPort();
    const started = await launch(port);
    if (started) return { port, taken, ...started };
    taken.push(port);
  }
  throw new Error(`${name}: every chosen port was taken by another process (${taken.join(', ')})`);
}

/** Waits for `ready`; null means that the child ended because its port was taken. */
async function watchStart({ entry, portTaken, ready }) {
  for (;;) {
    const log = readFileSync(entry.log, 'utf8');
    if (entry.ended) {
      if (portTaken.test(log)) return null;
      throw new Error(
        entry.ended.error?.message ??
          `ended with ${entry.ended.signal ?? `code ${entry.ended.code}`}`
      );
    }
    const result = await ready(log);
    if (result) return result;
    await delay(100);
  }
}

/** A cluster of this run: its own directory, a random password, one loopback port, no socket. */
export async function startPostgres({ context, run, tools, environments, pickPort }) {
  const data = join(run, 'postgres');
  const password = randomBytes(24).toString('hex');
  const passwordFile = join(run, 'postgres-password');
  writeFileSync(passwordFile, password, { mode: 0o600 });
  await context.run(
    'initdb',
    tools.initdb,
    [
      `--pgdata=${data}`,
      '--username=journey',
      '--encoding=UTF8',
      // Case conversion has to know Cyrillic, as in the working database.
      '--locale=C',
      '--locale-provider=icu',
      '--icu-locale=und',
      '--auth=scram-sha-256',
      `--pwfile=${passwordFile}`,
    ],
    { env: environments.postgres() }
  );

  const { port, pid, taken } = await startOnFreePort({
    name: 'PostgreSQL',
    pickPort,
    launch: async (candidate) => {
      const entry = context.start(
        `postgres-${candidate}`,
        tools.postgres,
        [
          ...['-D', data, '-p', String(candidate)],
          ...['-c', 'listen_addresses=127.0.0.1', '-c', 'unix_socket_directories='],
          ...['-c', 'fsync=off', '-c', 'full_page_writes=off', '-c', 'max_connections=60'],
        ],
        // Only the postmaster gets the signal: a fast shutdown first, so that it also releases its
        // shared memory. Its own processes are in other groups.
        {
          env: environments.postgres(),
          stopSignals: ['SIGINT', 'SIGQUIT', 'SIGKILL'],
          group: false,
        }
      );
      return watchStart({
        entry,
        portTaken: /could not bind IPv4 address "127\.0\.0\.1": Address already in use/,
        ready: (log) =>
          log.includes('database system is ready to accept connections') && { pid: entry.pid },
      });
    },
  });

  // The password and the data directory together prove that this is the cluster made above.
  const answer = await context.run(
    'psql',
    tools.psql,
    [
      ...['-XAtw', '-h', '127.0.0.1', '-p', String(port), '-U', 'journey', '-d', 'postgres'],
      ...['-c', 'SHOW data_directory'],
    ],
    { env: environments.postgres(password) }
  );
  const directory = answer.trim();
  if (!directory || realpathSync(directory) !== realpathSync(data))
    throw new Error(`The database on port ${port} is not the one this run started`);

  const url = new URL(`postgresql://127.0.0.1:${port}/clickmoji_journey`);
  url.username = 'journey';
  url.password = password;
  return { url: url.href, port, pid, taken };
}

function get(url) {
  return new Promise((resolve, reject) => {
    const call = request(url, { agent: false, timeout: 60_000 }, (response) => {
      const parts = [];
      response.on('data', (part) => parts.push(part));
      response.once('error', reject);
      response.once('end', () =>
        resolve({ status: response.statusCode, body: Buffer.concat(parts) })
      );
    });
    call.once('timeout', () => call.destroy(new Error('no answer in 60 seconds')));
    call.once('error', reject);
    call.end();
  });
}

/**
 * Proves that the server on `origin` runs this build on this database: the random build id and its
 * manifest are the ones on disk, and the catalogue holds the category that only this seed wrote.
 */
export async function checkServerIdentity({ origin, workspace, categoryId }) {
  const build = readFileSync(join(workspace, '.next/BUILD_ID'), 'utf8').trim();
  const manifest = `static/${build}/_buildManifest.js`;
  const expected = readFileSync(join(workspace, '.next', manifest));
  const served = await get(`${origin}/_next/${manifest}`);
  if (served.status !== 200 || !served.body.equals(expected))
    throw new Error(`The server on ${origin} does not serve the build of this run`);

  const catalogue = await get(`${origin}/api/categories`);
  let categories;
  try {
    categories = JSON.parse(catalogue.body.toString('utf8'));
  } catch {
    categories = null;
  }
  if (
    catalogue.status !== 200 ||
    !Array.isArray(categories) ||
    !categories.some((category) => category?.id === categoryId)
  )
    throw new Error(`The server on ${origin} does not use the database of this run`);
  return { build, categoryId };
}

export async function startServer({
  context,
  workspace,
  tools,
  environments,
  databaseUrl,
  categoryId,
  pickPort,
}) {
  const server = await startOnFreePort({
    name: 'The application server',
    pickPort,
    launch: async (port) => {
      const origin = `http://127.0.0.1:${port}`;
      const entry = context.start(
        `server-${port}`,
        tools.node,
        [
          join(workspace, 'node_modules/next/dist/bin/next'),
          ...['start', '--hostname', '127.0.0.1', '--port', String(port)],
        ],
        { cwd: workspace, env: environments.server(databaseUrl, origin) }
      );
      return watchStart({
        entry,
        portTaken: /EADDRINUSE/,
        ready: (log) => /Ready in/.test(log) && { origin, entry },
      });
    },
  });
  const identity = await checkServerIdentity({ origin: server.origin, workspace, categoryId });
  if (server.entry.ended) throw new Error('The application server ended right after its start');
  return { ...server, identity };
}

export function makePrivateDirectories(run) {
  for (const name of ['home', 'tmp', 'logs', 'network', 'workspace', 'out', 'out/frames'])
    mkdirSync(join(run, name), { mode: 0o700 });
  for (const name of ['user.npmrc', 'global.npmrc']) writeFileSync(join(run, 'home', name), '');
  for (const name of ['loaded', 'refused', 'downloads'])
    writeFileSync(join(run, 'network', `${name}.jsonl`), '');
}
