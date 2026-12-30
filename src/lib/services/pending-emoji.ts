import { readGoogleAiAccess } from '@/lib/services/google-ai-access';
import { randomUUID } from 'node:crypto';
import { activeImageModelSelection, resolveImagePricingConfig } from '@/lib/ai-pricing';
import { currentPictureUrl } from '@/lib/http-url';
import { prisma } from '@/lib/prisma';
import { visibleProductsWhere } from '@/lib/product-visibility';
import { canonicalStoredImageKey } from './stored-image-references';

const SCOPE_SECONDS = 7 * 24 * 60 * 60;
// A dispatch marker outlives any scope that can refer to that creation.
const ATTEMPT_SECONDS = SCOPE_SECONDS + 24 * 60 * 60;
const scopePattern = /^[a-f0-9-]{36}$/;
const scopeKey = (scope: string) => `pending-emoji:scope:${scope}`;
const attemptKey = (id: string) => `pending-emoji:attempt:${id}`;

type Scope = {
  userId: string;
  ids: string[];
  listId?: string;
  /** The products belong to a family: the membership in which they were made. */
  membership?: string;
};

function redisConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url, token } : null;
}

// The shared Redis already used for rate limiting is required here. A local fallback would
// let two server instances dispatch the same request.
async function redis<T>(...command: Array<string | number>): Promise<T> {
  const config = redisConfig();
  if (!config) throw new Error('Shared attempt store unavailable');
  const response = await fetch(config.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    cache: 'no-store',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('Shared attempt store unavailable');
  const data: { result: T; error?: unknown } = await response.json();
  if (data.error || !Object.hasOwn(data, 'result')) {
    throw new Error('Shared attempt store operation failed');
  }
  return data.result;
}

export function pendingEmojiProviderAvailable() {
  if (!readGoogleAiAccess('image')) return false;
  try {
    resolveImagePricingConfig(activeImageModelSelection('gemini'));
    return true;
  } catch {
    return false;
  }
}

export async function offerPendingEmoji(
  userId: string,
  ids: string[],
  listId?: string,
  membership?: string
) {
  const available = pendingEmojiProviderAvailable();
  if (redisConfig()) {
    try {
      const scope = randomUUID();
      const created = await redis(
        'SET',
        scopeKey(scope),
        JSON.stringify({ userId, ids, listId, membership } satisfies Scope),
        'EX',
        SCOPE_SECONDS,
        'NX'
      );
      if (created === 'OK')
        return { scope, available, reason: available ? null : 'provider' } as const;
    } catch {
      // The product write has completed. The persistent queue still contains these products.
    }
  }
  return { scope: null, available: false, reason: available ? 'scope' : 'provider' } as const;
}

/** `membership`: the present one, for the products of a family; a personal request names none. */
export async function readPendingEmojiScope(scope: unknown, userId: string, membership?: string) {
  if (typeof scope !== 'string' || !scopePattern.test(scope)) return null;
  const raw = await redis<string | null>('GET', scopeKey(scope));
  if (!raw) return null;
  const record: Scope = JSON.parse(raw);
  if (record.userId !== userId || record.membership !== membership) return null;
  if (record.listId) {
    const list = await prisma.list.findUnique({
      where: { id: record.listId, userId },
      select: { id: true },
    });
    if (!list) return null;
  }
  return record.ids;
}

export function pendingEmojiWhere(userId: string, scopedIds?: string[]) {
  return {
    ...visibleProductsWhere({ userId }),
    emojiPending: true,
    ...(scopedIds && { createdById: userId, id: { in: scopedIds }, imageUrl: null }),
  };
}

export function findPendingEmojiProducts(userId: string, scopedIds?: string[]) {
  return prisma.product.findMany({
    where: pendingEmojiWhere(userId, scopedIds),
    select: { id: true, name: true, nameEn: true },
    orderBy: { name: 'asc' },
  });
}

export async function readEmojiPreviews(ids: string[]) {
  if (ids.length === 0) return {};
  const results = await redis<Array<string | null>>('MGET', ...ids.map(attemptKey));
  return Object.fromEntries(
    ids.flatMap((id, i) => {
      const value = results[i];
      return value ? [[id, value === 'claimed' ? { attempted: true } : { imageUrl: value }]] : [];
    })
  ) as Record<string, { attempted?: true; imageUrl?: string }>;
}

export async function claimEmojiAttempt(id: string) {
  return (await redis('SET', attemptKey(id), 'claimed', 'EX', ATTEMPT_SECONDS, 'NX')) === 'OK';
}

export async function releaseUnusedEmojiAttempt(id: string) {
  await redis('DEL', attemptKey(id));
}

export async function storeEmojiPreview(id: string, imageUrl: string) {
  if (!canonicalStoredImageKey(imageUrl)) throw new Error('Invalid stored emoji address');
  if ((await redis('SET', attemptKey(id), currentPictureUrl(imageUrl), 'KEEPTTL', 'XX')) !== 'OK') {
    throw new Error('Emoji attempt was lost');
  }
}
