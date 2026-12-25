'use client';

import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { ImportPlace } from '@/hooks/import-place';
import { LOCALIZED_API_ERROR_HEADER, LOCALIZED_API_ERROR_VALUE } from '@/lib/api-error-source';
import type {
  ImportedProduct,
  ImportIssue,
  ImportIssueKind,
  ImportLineChoice,
  ImportReport,
} from '@/lib/import-request';
import type { ProductCard } from '@/lib/product-card';
import type { ProductDraft } from '@/lib/product-choice';
import { changedBy } from '@/lib/query-keys';
import type { PendingEmojiOffer } from '@/lib/pending-emoji-offer';
import { refreshQueryCache } from '@/lib/refresh-query-cache';

// Mutations that change more than one cached entity. Each invalidates the keys listed for it in
// `changedBy`, so the screens that read those entities refetch instead of showing stale data for
// the five-minute staleTime.

export type ImportResults = ImportReport & { emojiOffer?: PendingEmojiOffer };

/**
 * A failed import request. `answered` is true only for an error marked by the app itself.
 * Otherwise the outcome is unknown: the same request may be sent again only by
 * the person, and with the same id, so the server can recognise it (AGE-1979, FR-10).
 */
export class ImportRequestError extends Error {
  constructor(
    message: string,
    readonly answered: boolean,
    readonly status?: number,
    readonly code?: string
  ) {
    super(message);
  }
}

function invalidate(queryClient: QueryClient, keys: ReadonlyArray<readonly unknown[]>) {
  // Not awaited: navigation after a mutation should not wait for refetches.
  for (const queryKey of keys) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Only an error the app marked as its own (see api-error-source) carries text in the request
// language; a gateway's JSON `error` is not shown.
function localizedApiErrorMessage(res: Response, body: unknown): string | null {
  if (res.headers.get(LOCALIZED_API_ERROR_HEADER) !== LOCALIZED_API_ERROR_VALUE) return null;
  if (!isRecord(body)) return null;
  const message = body.error;
  return typeof message === 'string' && message.trim() ? message : null;
}

function isImportResponse(body: unknown): body is { results: Record<string, unknown> } {
  if (!isRecord(body) || !isRecord(body.results)) return false;
  const results = body.results;
  return ['added', 'created', 'unresolved'].every((key) => Array.isArray(results[key]));
}

const textOf = (value: unknown) => (typeof value === 'string' ? value : '');

const ISSUE_KINDS: readonly ImportIssueKind[] = [
  'exact',
  'similar',
  'split',
  'new',
  'unavailable',
  'unknown',
  'unrecognized',
  'limit',
];

// Turns the route's report into the shapes the window renders. Every entry is checked before it
// is shown: a non-object entry is dropped from the lists of successes, but an unresolved entry is
// kept (as an unrecognized line) so the count of lines without a result stays honest.
function normalizeImportResults(report: Record<string, unknown>): ImportResults {
  const entries = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is Record<string, unknown> => isRecord(item))
      : [];
  const strings = (value: unknown) =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  const product = (item: Record<string, unknown>): ImportedProduct => ({
    id: textOf(item.id),
    name: textOf(item.name),
    category: textOf(item.category),
    ...(typeof item.note === 'string' ? { note: item.note } : {}),
  });
  const isCard = (card: Record<string, unknown>) =>
    typeof card.id === 'string' && typeof card.name === 'string' && isRecord(card.category);
  const unresolved = (entry: unknown): ImportIssue => {
    const item = isRecord(entry) ? entry : {};
    const { draft } = item;
    const usableDraft =
      isRecord(draft) &&
      [draft.nameRu, draft.nameEn, draft.categoryId].every((value) => typeof value === 'string');
    const known = ISSUE_KINDS.find((kind) => kind === item.kind);
    return {
      line: typeof item.line === 'number' ? item.line : -1,
      text: textOf(item.text),
      name: textOf(item.name),
      ...(typeof item.note === 'string' && { note: item.note }),
      ...(typeof item.addition === 'string' && { addition: item.addition }),
      kind: !known || (known === 'new' && !usableDraft) ? 'unrecognized' : known,
      cards: entries(item.cards).filter(isCard) as ProductCard[],
      rejected: strings(item.rejected),
      ...(item.single === true && { single: true }),
      ...(item.divided === true && { divided: true }),
      ...(Array.isArray(item.parts) && { parts: strings(item.parts) }),
      ...(usableDraft && { draft: draft as ProductDraft }),
      ...(typeof item.category === 'string' && { category: item.category }),
      ...(typeof item.message === 'string' && { message: item.message }),
    };
  };
  const offer = report.emojiOffer;
  return {
    ...(isRecord(offer) &&
      (typeof offer.scope === 'string' || offer.scope === null) &&
      typeof offer.available === 'boolean' &&
      (offer.reason === 'scope' || offer.reason === 'provider' || offer.reason === null) && {
        emojiOffer: { scope: offer.scope, available: offer.available, reason: offer.reason },
      }),
    added: entries(report.added).map(product),
    created: entries(report.created).map(product),
    unresolved: Array.isArray(report.unresolved) ? report.unresolved.map(unresolved) : [],
  };
}

export type ImportRequest = {
  listId: string;
  requestId: string;
  text: string;
  choices?: ImportLineChoice[];
};

export function useImportListText(place?: ImportPlace) {
  const queryClient = useQueryClient();
  const t = useTranslations('lists');
  const refresh = (listId: string, createdProducts: boolean) => {
    if (place) place.refresh(createdProducts);
    else refreshQueryCache(queryClient, changedBy.importText(listId, createdProducts));
  };

  return useMutation({
    // A repeat could pay for a second parse, so only a person may ask for one.
    retry: false,
    mutationFn: async (request: ImportRequest) => {
      let res: Response;
      try {
        res = await fetch(place?.url ?? '/api/lists/import-text', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...place?.headers },
          body: JSON.stringify(request),
        });
      } catch {
        // No response at all (offline, dropped connection): never show the browser's own text.
        throw new ImportRequestError(t('importMutation.network'), false);
      }
      // A body that is not JSON (a gateway page, an empty body) is treated as an unknown body.
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        place?.onRefusal?.(data);
        const message = localizedApiErrorMessage(res, data);
        throw new ImportRequestError(
          message ?? t('importMutation.failed'),
          message !== null,
          res.status,
          message !== null && isRecord(data) && typeof data.code === 'string'
            ? data.code
            : undefined
        );
      }
      if (!isImportResponse(data)) {
        throw new ImportRequestError(t('importMutation.failed'), false);
      }
      return { results: normalizeImportResults(data.results) };
    },
    onSuccess: (data, { listId }) => {
      // Preserve the import endpoint's real report even if refetch fails.
      // The list-key policy of refreshQueryCache keeps a running required reload alive (AGE-1649).
      refresh(listId, data.results.created.length > 0);
    },
    onError: (error, { listId }) => {
      // The lost answer may have been about items that are already in the list.
      if (error instanceof ImportRequestError && !error.answered) {
        refresh(listId, false);
      }
    },
  });
}

export function useCompleteList() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (listId: string) => {
      const response = await fetch('/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ listId }),
      });
      if (!response.ok) {
        throw new Error('Failed to complete list');
      }
      return response.json();
    },
    onSuccess: (_history, listId) => {
      invalidate(queryClient, changedBy.completeList(listId));
    },
  });
}

export function useRestoreHistory() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({ historyId, name }: { historyId: string; name?: string }) => {
      const response = await fetch(`/api/history/${historyId}/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) {
        throw new Error('Failed to restore history');
      }
      return (await response.json()) as {
        listId: string;
        createdCount: number;
        skippedCount: number;
      };
    },
    onSuccess: () => {
      invalidate(queryClient, changedBy.restoreHistory());
    },
  });
}
