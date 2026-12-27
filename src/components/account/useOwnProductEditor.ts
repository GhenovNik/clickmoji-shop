'use client';

import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocale } from 'next-intl';
import {
  isFormer,
  newestVersion,
  normalizeProductName,
  reconcile,
  shownName,
  type OwnProduct,
  type OwnProductChange,
  type OwnProductList,
} from '@/lib/own-product';
import {
  deleteOwnProduct,
  editOwnProduct,
  readOwnProducts,
  type OwnProductAnswer,
} from '@/lib/own-product-client';
import {
  eraseDraft,
  isRevoked,
  keepDraft,
  newFormInstance,
  type FormInstance,
  type OwnProductDraft,
} from '@/lib/own-product-draft';
import { usePersonalPicture } from '@/store/personalPicture';
import { cardId, type ProductCard } from '@/lib/product-card';
import { changedBy, queryKeys } from '@/lib/query-keys';
import { refreshQueryCache } from '@/lib/refresh-query-cache';

/**
 * The pair that a confirmation speaks of (FR-25): the version of the product with the picture that
 * was shown as the old one, and the token of the new one. A press sends exactly these.
 */
export type ShownPair = { accountId: string; version: string; token: string };

/** The form of one product: what stands in its fields and what they showed before the typing. */
export type Editing = Omit<OwnProductDraft, 'accountId' | 'instance'> & {
  confirm: 'picture' | 'delete' | null;
  /** The screen of a new picture, when it is open, with its confirmation. */
  drawing: { confirm: ShownPair | null } | null;
};

type Sent = { change: OwnProductChange; updatedAt: string } | null;

/** What the form has to tell after a press. */
export type EditorMessage =
  | { kind: 'refused'; message: string; retry: boolean; minutes: number | null; sent: Sent }
  | { kind: 'signed-out' }
  | { kind: 'choice'; name: string; cards: ProductCard[]; canReject: boolean }
  /** Somebody else has changed the product: the present values stand beside the typed ones. */
  | { kind: 'conflict'; product: OwnProduct }
  | { kind: 'not-saved'; deletion: boolean; picture: boolean }
  /** Nobody knows whether it was written. `checking` while the list is read. */
  | { kind: 'unknown'; sent: Sent; checking: boolean }
  | { kind: 'picture-removed' }
  | { kind: 'picture-put' }
  /** The draft cannot be put any more; the server says why. */
  | { kind: 'no-picture'; message: string }
  /** What was shown to confirm has changed, so it was not sent. */
  | { kind: 'pair-changed' };

/** How a form was left, for the list to tell. */
export type Left = { notice: 'saved' | 'deleted' | 'gone' | null; productId: string };

export function useOwnProductEditor({
  accountId,
  draft,
  onLeft,
}: {
  accountId: string;
  /** What was typed before the page was replaced. */
  draft: OwnProductDraft | null;
  onLeft: (left: Left) => void;
}) {
  const locale = useLocale();
  const client = useQueryClient();
  const [editing, setEditing] = useState<Editing | null>(() => {
    if (!draft) return null;
    const { productId, name, categoryId, base } = draft;
    return { productId, name, categoryId, base, confirm: null, drawing: null };
  });
  const [message, setMessage] = useState<EditorMessage | null>(null);
  const [busy, setBusy] = useState(false);
  // The form of now. Every line after an `await` asks whether it is still the one that sent.
  const [first] = useState(() => (draft ? newFormInstance() : null));
  const instance = useRef<FormInstance | null>(first);
  const pending = useRef<FormInstance | null>(null);
  const mounted = useRef(true);
  // The answer comes after renders, so it reads the form of now and not the one of the press.
  const form = useRef(editing);
  form.current = editing;

  useEffect(() => {
    mounted.current = true;
    // A form that opens a kept draft is the one that writes it from now on.
    if (draft && first && instance.current === first) {
      const { accountId: owner, productId, name, categoryId, base } = draft;
      keepDraft({ accountId: owner, productId, name, categoryId, base }, first);
    }
    return () => {
      mounted.current = false;
    };
  }, [draft, first]);

  const update = (next: Editing | null) => {
    form.current = next;
    setEditing(next);
  };

  /** What the person does in a form after all forms were ended makes it a new one. */
  const renewed = () => {
    if (instance.current && isRevoked(instance.current)) instance.current = newFormInstance();
    return instance.current;
  };

  /** Written at once: nothing tells a page that the sign-in is about to replace it. */
  const remember = ({ productId, name, categoryId, base }: Editing) => {
    const mine = instance.current;
    if (!mine) return;
    if (name === base.name && categoryId === base.categoryId) {
      eraseDraft({ accountId, productId, instance: mine });
    } else keepDraft({ accountId, productId, name, categoryId, base }, mine);
  };

  /** One form ends and another starts: nothing of the former one is waited for. */
  const replace = (next: FormInstance | null) => {
    instance.current = next;
    pending.current = null;
    setBusy(false);
  };

  const open = (product: OwnProduct) => {
    const name = shownName(product, locale);
    const { id: productId, categoryId, updatedAt } = product;
    replace(newFormInstance());
    setMessage(null);
    update({
      productId,
      name,
      categoryId,
      base: { name, categoryId, updatedAt },
      confirm: null,
      drawing: null,
    });
  };

  const leave = (notice: Left['notice']) => {
    const productId = form.current?.productId;
    const mine = instance.current;
    if (productId && mine) eraseDraft({ accountId, productId, instance: mine });
    replace(null);
    setMessage(null);
    update(null);
    if (productId) onLeft({ notice, productId });
  };

  const type = (values: Partial<Pick<Editing, 'name' | 'categoryId'>>) => {
    if (!form.current) return;
    const next = { ...form.current, ...values };
    renewed();
    remember(next);
    update(next);
    // The cards answer one name; the other messages answer one press.
    if (message && (values.name !== undefined || message.kind !== 'choice')) {
      if (message.kind !== 'conflict') setMessage(null);
    }
  };

  const ask = (confirm: Editing['confirm']) => {
    if (!form.current || pending.current) return;
    setMessage(null);
    update({ ...form.current, confirm });
  };

  /** Opens or leaves the screen of a new picture; nothing is sent. */
  const draw = (open: boolean) => {
    if (!form.current || pending.current) return;
    setMessage(null);
    update({ ...form.current, drawing: open ? { confirm: null } : null });
  };

  /** Asks before an old picture gives way, or closes the question. */
  const confirmPicture = (pair: ShownPair | null) => {
    if (!form.current?.drawing || pending.current) return;
    setMessage(null);
    update({ ...form.current, drawing: { confirm: pair } });
  };

  /** The shown pair is not the one of the question any more: it has to be asked again. */
  const dropConfirmation = () => {
    if (!form.current?.drawing?.confirm || pending.current) return;
    update({ ...form.current, drawing: { confirm: null } });
    setMessage({ kind: 'pair-changed' });
  };

  /**
   * The present product becomes what the fields are compared with. A field that was not typed in
   * takes the present value; a typed one stays. Returns whether the name or the category differ.
   */
  const adopt = (product: OwnProduct) => {
    const current = form.current;
    if (!current) return false;
    // It is on the screen now, so the list holds it too, also after this form is closed.
    client.setQueryData<OwnProductList>(queryKeys.ownProducts(), (list) =>
      list?.accountId === accountId
        ? {
            accountId,
            products: list.products.map((one) => (one.id === product.id ? product : one)),
          }
        : list
    );
    const base = {
      name: shownName(product, locale),
      categoryId: product.categoryId,
      updatedAt: product.updatedAt,
    };
    const next: Editing = {
      ...current,
      name: current.name === current.base.name ? base.name : current.name,
      categoryId:
        current.categoryId === current.base.categoryId ? base.categoryId : current.categoryId,
      base,
    };
    remember(next);
    update(next);
    return base.name !== current.base.name || base.categoryId !== current.base.categoryId;
  };

  /**
   * The newest version of the product of the form that the person has seen: in the form or in the
   * shown list. Asked at the press; no answer and no read of a former version is believed after it.
   */
  const knownVersion = () => {
    const current = form.current;
    if (!current) return '';
    const list = client.getQueryData<OwnProductList>(queryKeys.ownProducts());
    const shown =
      list?.accountId === accountId
        ? list.products.find((one) => one.id === current.productId)
        : undefined;
    return newestVersion(current.base.updatedAt, shown?.updatedAt);
  };

  const refresh = () => refreshQueryCache(client, changedBy.ownProduct());
  const refreshOthers = () => {
    const [ownList] = queryKeys.ownProducts();
    refreshQueryCache(
      client,
      changedBy.ownProduct().filter(([key]) => key !== ownList)
    );
  };

  const written = (product: OwnProduct | null, sent: Sent) => {
    refresh();
    if (!sent) return leave('deleted');
    const { removeImage, pictureToken } = sent.change;
    if ((!removeImage && pictureToken === undefined) || !product) return leave('saved');
    const changed = adopt(product);
    if (form.current) update({ ...form.current, confirm: null, drawing: null });
    if (pictureToken !== undefined) {
      const { forgetDraft, load } = usePersonalPicture.getState();
      forgetDraft(pictureToken);
      // What is left of the month is read anew.
      void load();
    }
    const done = pictureToken === undefined ? 'picture-removed' : 'picture-put';
    setMessage(changed ? { kind: 'conflict', product } : { kind: done });
  };

  /** A message about a change stands by the fields, one about a deletion under its question. */
  const tell = (next: EditorMessage, sent: Sent) => {
    if (sent && form.current?.confirm) update({ ...form.current, confirm: null });
    if (sent && form.current?.drawing?.confirm) {
      update({ ...form.current, drawing: { confirm: null } });
    }
    setMessage(next);
  };

  /** After a change by another or a refused picture: the draft and what is left are read anew. */
  const reloadPicture = (sent: Sent) => {
    if (sent?.change.pictureToken !== undefined) void usePersonalPicture.getState().load();
  };

  async function check(sent: Sent, known: string, live: () => boolean) {
    const productId = form.current?.productId;
    if (!productId) return;
    tell({ kind: 'unknown', sent, checking: true }, sent);
    const read = await readOwnProducts();
    if (!live()) return;
    const result = reconcile(
      read.status === 'read' ? read : { status: 'unknown' },
      accountId,
      productId,
      sent,
      known
    );
    if (result.kind === 'unknown') return tell({ kind: 'unknown', sent, checking: false }, sent);
    const { products } = result;
    client.setQueryData(queryKeys.ownProducts(), {
      accountId: result.kind === 'other-account' ? result.accountId : accountId,
      products,
    });
    switch (result.kind) {
      case 'other-account':
        return leave(null);
      case 'gone':
        refresh();
        return leave(sent ? 'gone' : 'deleted');
      case 'saved':
        return written(result.product, sent);
      case 'not-saved':
        return tell(
          {
            kind: 'not-saved',
            deletion: !sent,
            picture: sent?.change.pictureToken !== undefined,
          },
          sent
        );
      case 'conflict':
        refresh();
        adopt(result.product);
        reloadPicture(sent);
        return tell({ kind: 'conflict', product: result.product }, sent);
    }
  }

  /** `live` was asked right before: the answer belongs to the form of now. */
  async function handle(
    received: OwnProductAnswer,
    sent: Sent,
    known: string,
    live: () => boolean,
    name?: string
  ) {
    // An answer with a version before the known one proves nothing, as one that cannot be read.
    const former =
      'product' in received && !!received.product && isFormer(received.product.updatedAt, known);
    const answer: OwnProductAnswer = former ? { kind: 'reconcile' } : received;
    switch (answer.kind) {
      case 'done':
        return written(answer.product, sent);
      case 'changed':
        refresh();
        adopt(answer.product);
        reloadPicture(sent);
        return tell({ kind: 'conflict', product: answer.product }, sent);
      case 'no-picture':
        reloadPicture(sent);
        return tell({ kind: 'no-picture', message: answer.message }, sent);
      case 'choice':
        return tell(
          {
            kind: 'choice',
            name: name ?? '',
            cards: answer.cards,
            canReject: answer.canReject,
          },
          sent
        );
      case 'refused':
        return tell({ ...answer, sent }, sent);
      case 'signed-out':
        return tell({ kind: 'signed-out' }, sent);
      case 'reconcile':
        // What other screens show may be stale now, whatever the read will tell. The list of the own
        // products is written only by the check: a former version must not replace it.
        refreshOthers();
        return check(sent, known, live);
    }
  }

  /** One request at a time of one form: a second press while one runs sends nothing. */
  const run = async (action: (live: () => boolean) => Promise<void>) => {
    const mine = renewed();
    if (!mine || pending.current === mine) return;
    pending.current = mine;
    setBusy(true);
    try {
      await action(() => mounted.current && instance.current === mine && !isRevoked(mine));
    } finally {
      if (pending.current === mine) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  const send = (change: OwnProductChange, rejected?: ProductCard[], shown?: string) =>
    run(async (live) => {
      const current = form.current;
      if (!current) return;
      const sent = { change, updatedAt: shown ?? current.base.updatedAt };
      const known = knownVersion();
      setMessage(null);
      const answer = await editOwnProduct(accountId, current.productId, {
        ...change,
        updatedAt: sent.updatedAt,
        ...(change.name !== undefined &&
          rejected && { confirmation: { name: change.name, rejected: rejected.map(cardId) } }),
      });
      if (live()) await handle(answer, sent, known, live, change.name);
    });

  /** The fields that differ from what they showed; null when there is nothing to save. */
  const changes = (): OwnProductChange | null => {
    if (!editing) return null;
    const name = normalizeProductName(editing.name);
    if (!name) return null;
    const change: OwnProductChange = {
      ...(name !== editing.base.name && { name }),
      ...(editing.categoryId !== editing.base.categoryId && { categoryId: editing.categoryId }),
    };
    return Object.keys(change).length ? change : null;
  };

  return {
    editing,
    message,
    busy,
    changes: changes(),
    open,
    leave,
    type,
    ask,
    draw,
    confirmPicture,
    dropConfirmation,
    /** Puts the draft in place of the picture of the version that was shown. */
    putPicture: (pictureToken: string, version: string) =>
      void send({ pictureToken }, undefined, version),
    /** `rejected` are the similar cards the person has seen and turned down. */
    save: (rejected?: ProductCard[]) => {
      const change = changes();
      if (change) void send(change, rejected);
    },
    removePicture: () => void send({ removeImage: true }),
    remove: () =>
      void run(async (live) => {
        const current = form.current;
        if (!current) return;
        const known = knownVersion();
        setMessage(null);
        const answer = await deleteOwnProduct(accountId, current.productId);
        if (live()) await handle(answer, null, known, live);
      }),
    checkAgain: (sent: Sent) => void run((live) => check(sent, knownVersion(), live)),
  };
}

export type OwnProductEditor = ReturnType<typeof useOwnProductEditor>;
