import { spawnSync } from 'node:child_process';

/** Keep the secret in this process: never put it in argv or a child environment. */
export function readGeminiKeychain(): string {
  const result = spawnSync(
    'security',
    ['find-generic-password', '-s', 'gemini-api-clickmojo', '-w'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024,
    }
  );
  if (result.error || result.status !== 0) throw new Error('Keychain lookup failed');
  // security adds one newline; do not trim other characters from the secret.
  const key = result.stdout.replace(/\r?\n$/, '');
  if (!key.trim()) throw new Error('Empty Keychain secret');
  return key;
}
