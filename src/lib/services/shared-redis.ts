// The shared Upstash Redis, reached over REST. There is no local fallback on purpose: callers use
// it to stop two server instances from starting the same paid call.

export function sharedRedisConfigured() {
  return redisConfig() !== null;
}

function redisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

export async function sharedRedis<T>(...command: Array<string | number>): Promise<T> {
  const config = redisConfig();
  if (!config) throw new Error('Shared store unavailable');
  const response = await fetch(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    cache: 'no-store',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('Shared store unavailable');
  const data: { result: T; error?: unknown } = await response.json();
  if (data.error || !Object.hasOwn(data, 'result')) {
    throw new Error('Shared store operation failed');
  }
  return data.result;
}
