import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { startContainer } from '../backup/test/containers.mjs';

// The fresh, loopback-only PostgreSQL container of the scripts/test-*-postgres.ts commands. The container is
// removed, with its volume, only when it is proven to be the one that was started here.

export function formatCommandError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const stderrValue = (error as { stderr?: unknown }).stderr;
  const stderrText =
    typeof stderrValue === 'string'
      ? stderrValue.trim()
      : Buffer.isBuffer(stderrValue)
        ? stderrValue.toString('utf8').trim()
        : '';
  if (stderrText && !error.message.includes(stderrText)) {
    return `${error.message}: ${stderrText}`;
  }
  return error.message;
}

const docker = (...args: string[]) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

export function assertLocalPinnedImageAvailable(image: string): void {
  let imageId: string;
  try {
    imageId = docker('image', 'inspect', '--format', '{{.Id}}', image);
  } catch (error) {
    throw new Error(
      `Offline PostgreSQL prerequisite failed: pre-staged local pinned image "${image}" is unavailable (no pull will be attempted): ${formatCommandError(error)}`
    );
  }
  if (!imageId) {
    throw new Error(
      `Offline PostgreSQL prerequisite failed: pre-staged local pinned image "${image}" returned an empty image ID`
    );
  }
}

type Server = {
  /** The container is named `clickmoji-<name>-test-<uuid>`. */
  name: string;
  database: string;
  image: string;
  /** Whether Docker may download the image. */
  pull?: boolean;
};

async function ready(id: string, database: string): Promise<string> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      docker('exec', id, 'pg_isready', '-U', 'postgres', '-d', database);
      break;
    } catch {
      if (Date.now() >= deadline) throw new Error('Disposable PostgreSQL did not become ready');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const port = docker('port', id, '5432/tcp').match(/^127\.0\.0\.1:(\d+)$/)?.[1];
  if (!port) throw new Error('Expected a loopback-only Docker port');
  return `postgresql://postgres@127.0.0.1:${port}/${database}`;
}

/** Runs `work` with the address of the server. A failure of `work` and one of the removal are both told. */
export async function withDisposablePostgres(
  { name, database, image, pull = false }: Server,
  work: (url: string) => void | Promise<void>
): Promise<void> {
  const { id, remove } = startContainer(`clickmoji-${name}-test-${randomUUID()}`, [
    ...(pull ? [] : ['--pull=never']),
    ...['-e', 'POSTGRES_HOST_AUTH_METHOD=trust', '-e', `POSTGRES_DB=${database}`],
    ...['-p', '127.0.0.1::5432', image],
  ]);
  const errors: unknown[] = [];
  try {
    await work(await ready(id, database));
  } catch (error) {
    errors.push(error);
  }
  try {
    remove();
  } catch (error) {
    errors.push(error);
  }
  if (errors.length > 1)
    throw new AggregateError(errors, errors.map(formatCommandError).join('; '));
  if (errors.length === 1) throw errors[0];
}
