/**
 * What is typed in the form of an own product and not saved (AGE-2090, FR-13). It lives in the
 * store of the tab, so it outlives an expired sign-in: the sign-in replaces the page. Every change is
 * written at once, because nothing tells a page that it is about to be replaced.
 */
export type OwnProductDraft = {
  /** Whose it is: it is never shown to another account. */
  accountId: string;
  productId: string;
  /** The form that wrote it last. */
  instance: string;
  /** What stands in the fields. */
  name: string;
  categoryId: string;
  /** What the fields showed before the typing, and of which version. */
  base: { name: string; categoryId: string; updatedAt: string };
};

/**
 * One opened form. An answer that arrives after a request may write only for the form that sent it,
 * and only while nothing has ended all forms: a sign-out or a deletion of the account.
 */
export type FormInstance = { id: string; epoch: number };

let epoch = 0;
let opened = 0;

export const newFormInstance = (): FormInstance => ({
  id: `${Date.now()}-${(opened += 1)}-${Math.random()}`,
  epoch,
});

export const isRevoked = (instance: FormInstance) => instance.epoch !== epoch;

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
      [draft.accountId, draft.productId, draft.instance, draft.name, draft.categoryId].every(
        isText
      ) &&
      base &&
      [base.name, base.categoryId, base.updatedAt].every(isText)
      ? (draft as OwnProductDraft)
      : null;
  } catch {
    return null;
  }
}

/** Never for an ended form, and never over what another account has typed. */
export function keepDraft(draft: Omit<OwnProductDraft, 'instance'>, instance: FormInstance) {
  const kept = readDraft();
  if (isRevoked(instance) || (kept && kept.accountId !== draft.accountId)) return;
  try {
    store()?.setItem(KEY, JSON.stringify({ ...draft, instance: instance.id }));
  } catch {
    // A full or forbidden store: the form still holds what is typed.
  }
}

function remove() {
  try {
    store()?.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}

/** A form erases what it wrote itself, of its account and its product. */
export function eraseDraft(owner: {
  accountId: string;
  productId: string;
  instance: FormInstance;
}) {
  const kept = readDraft();
  if (
    kept?.accountId === owner.accountId &&
    kept.productId === owner.productId &&
    kept.instance === owner.instance.id
  ) {
    remove();
  }
}

/** A sign-out or a deletion of the account: nothing typed stays, and no open form writes again. */
export function revokeDrafts() {
  epoch += 1;
  remove();
}

/** Another account is seen in this tab: what was typed before is not its business. */
export function eraseDraftOfOthers(accountId: string) {
  if (readDraft()?.accountId !== accountId) remove();
}
