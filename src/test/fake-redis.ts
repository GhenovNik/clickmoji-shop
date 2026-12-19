import { vi } from 'vitest';

/** The subset of Upstash REST commands the app uses, kept in a Map behind a stubbed `fetch`. */
export function stubSharedRedis() {
  const values = new Map<string, string>();
  const commands: string[][] = [];
  const control = {
    values,
    commands,
    /** Rejects a command before it is applied. */
    fail: (_command: string[]): boolean => false,
    /** Applies a command and then loses its answer. */
    loseAnswer: (_command: string[]): boolean => false,
  };
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://redis.invalid');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 'synthetic-token');
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const command = (JSON.parse(init.body) as Array<string | number>).map(String);
    commands.push(command);
    if (control.fail(command)) throw new Error('redis unavailable');
    const [name, key, value, ...flags] = command;
    let result: unknown = null;
    if (name === 'GET') result = values.get(key) ?? null;
    if (name === 'DEL') result = Number(values.delete(key));
    if (name === 'MGET') result = command.slice(1).map((one) => values.get(one) ?? null);
    if (name === 'SET') {
      const blocked =
        (flags.includes('NX') && values.has(key)) || (flags.includes('XX') && !values.has(key));
      if (!blocked) {
        values.set(key, value);
        result = 'OK';
      }
    }
    if (control.loseAnswer(command)) throw new Error('answer lost');
    return Response.json({ result });
  });
  return control;
}
