/**
 * What is typed in the form of an own product and not saved (AGE-2090, FR-13). It lives in the
 * store of the tab, so it outlives an expired sign-in: the sign-in replaces the page. Every change is
 * written at once, because nothing tells a page that it is about to be replaced.
 */
export type OwnProductDraft = {
  /** Whose it is: it is never shown to another account. */
  accountId: string;
  productId: string;
  /** What stands in the fields. */
  name: string;
  categoryId: string;
  /** What the fields showed before the typing, and of which version. */
  base: { name: string; categoryId: string; updatedAt: string };
};

const KEY = 'clickmoji:own-product-draft';

/** The store of the tab; nothing on a server, and nothing where the browser refuses it. */
function store() {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

const isText = (value: unknown): value is string => typeof value === 'string';

export function readDraft(): OwnProductDraft | null {
  try {
    const draft = JSON.parse(store()?.getItem(KEY) ?? 'null') as Partial<OwnProductDraft> | null;
    const base = draft?.base;
    return draft &&
      [draft.accountId, draft.productId, draft.name, draft.categoryId].every(isText) &&
      base &&
      [base.name, base.categoryId, base.updatedAt].every(isText)
      ? (draft as OwnProductDraft)
      : null;
  } catch {
    return null;
  }
}

export function keepDraft(draft: OwnProductDraft) {
  try {
    store()?.setItem(KEY, JSON.stringify(draft));
  } catch {
    // A full or forbidden store: the form still holds what is typed.
  }
}

export function eraseDraft() {
  try {
    store()?.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}

/** Another account is seen in this tab: what was typed before is not its business. */
export function eraseDraftOfOthers(accountId: string) {
  if (readDraft()?.accountId !== accountId) eraseDraft();
}
