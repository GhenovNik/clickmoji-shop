import { create } from 'zustand';
import { reduceModelPhoto } from '@/lib/reduce-model-photo';
import {
  askOutcome,
  fetchInfo,
  sendPress,
  sendSave,
  type PictureInfo,
  type PressAnswer,
  type PressData,
  type Problem,
  type SaveAnswer,
} from '@/lib/personal-picture-client';

// What the screens of personal pictures remember (AGE-2098). It lives here and not in the window, so
// that closing the window during a wait loses nothing: the press goes on and its picture is there
// when the window is opened again. It is memory only, never the storage of the browser: it holds a
// photo and typed words, and it is emptied when the account changes.

/** Pauses before the outcome of a press with a lost answer is asked for. */
export const LOST_PAUSES_MS = [1_000, 3_000, 8_000];
/** While a picture is drawn: past the two minutes after which the server records a silent call. */
export const RUNNING_PAUSES_MS = Array<number>(30).fill(5_000);
export const SAVE_REPEAT_PAUSE_MS = 1_000;

/** After these the attempt exists, so the next press is a new one with a new id. */
const AFTER_A_CALL = new Set(['personal_refused_by_rules', 'personal_no_picture']);

export type PressPhase = 'sending' | 'checking' | 'unconfirmed';
export type ActivePress = { data: PressData; phase: PressPhase; why: 'lost' | 'running' | null };
export type SavedProduct = Extract<SaveAnswer, { kind: 'saved' }>['product'];

type Form = {
  mode: 'text' | 'photo';
  name: string;
  hint: string;
  photo: { blob: Blob; url: string } | null;
};

type State = {
  info: PictureInfo | null;
  infoFailed: boolean;
  /**
   * An answer of this account has had pictures to offer: the switch was on, or a draft was there. Until
   * then a failed request says nothing, so a site without them looks as it did (FR-19).
   */
  offered: boolean;
  form: Form;
  preparing: boolean;
  /** The person went back from the draft to the two forms. */
  editing: boolean;
  press: ActivePress | null;
  /** A press that no call may have: the same data goes out again with the same id. */
  retry: PressData | null;
  /**
   * The person went on from a press of `retry` whose outcome is not known. Only an answer about that
   * id, a press with another id or another account ends it.
   */
  outcomeUnknown: boolean;
  /** The press that made the draft, for «Another variant». */
  madeFrom: { token: string; data: PressData } | null;
  problem: Problem | null;
  /** The name typed under a draft. */
  typedName: { token: string; value: string } | null;
  saving: boolean;
  /** A save without an answer: it is repeated with this token. */
  unsavedToken: string | null;
  saveProblem: Problem | null;
  saved: SavedProduct | null;
  /** A picture that this window has just drawn, to announce it. */
  arrived: string | null;
  /** The own product whose screen is open; null in the window of a new item. */
  screen: { productId: string; name: string } | null;
};

type Actions = {
  observeOwner: (userId: string | null) => void;
  load: () => Promise<void>;
  setMode: (mode: Form['mode']) => void;
  setName: (name: string) => void;
  setHint: (hint: string) => void;
  choosePhoto: (file: File) => Promise<void>;
  setEditing: (editing: boolean) => void;
  setTypedName: (value: string) => void;
  /** `productId` is taken now, with the rest of what is sent, and never read again. */
  startPress: (categoryId: string, productId?: string) => Promise<void>;
  another: (categoryId: string, productId?: string) => Promise<void>;
  /** The screen of the picture of one own product is opened: its name is what would be drawn. */
  openFor: (productId: string, name: string) => void;
  /** That screen is left; what it put into the fields is not the person's own text. */
  closeFor: () => void;
  /** The draft of this token is a picture of a product now. */
  forgetDraft: (token: string) => void;
  check: () => Promise<void>;
  /** Opens the fields again after a lost press. It sends nothing. */
  changeOrRetry: () => void;
  save: (categoryId: string, rejected?: string[]) => Promise<SavedProduct | null>;
  dismissSaved: () => void;
};

const emptyForm = (): Form => ({ mode: 'text', name: '', hint: '', photo: null });

const initial = (): State => ({
  info: null,
  infoFailed: false,
  offered: false,
  form: emptyForm(),
  preparing: false,
  editing: false,
  press: null,
  retry: null,
  outcomeUnknown: false,
  madeFrom: null,
  problem: null,
  typedName: null,
  saving: false,
  unsavedToken: null,
  saveProblem: null,
  saved: null,
  arrived: null,
  screen: null,
});

/** The account the memory belongs to; nothing of one account is shown to the next. */
let owner: string | null = null;
/** Goes up when the memory is emptied, so that late answers of before are dropped. */
let epoch = 0;
let infoRequest = 0;
let photoRequest = 0;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Wanted = Omit<PressData, 'id'>;

/** Words with their blanks folded: what the screen shows as the same is sent as the same. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
export const isBlank = (value: string) => !oneLine(value);

/**
 * The one writing of what a press sends, applied in `send` only. The server pays an id once and its
 * digest covers every byte, so the same data has to be the same bytes, from whichever screen it goes.
 */
const canonical = ({ form, categoryId, name, hint, photo, productId }: Wanted): Wanted => ({
  form,
  categoryId,
  ...(form === 'text'
    ? { name: oneLine(name), hint: '', photo: null }
    : { name: '', hint: oneLine(hint), photo }),
  ...(productId !== undefined && { productId }),
});

/** Both in the canonical writing. */
const sameData = (a: PressData, b: Wanted) =>
  a.form === b.form &&
  a.categoryId === b.categoryId &&
  a.name === b.name &&
  a.hint === b.hint &&
  a.photo === b.photo &&
  a.productId === b.productId;

/** Whether `wanted` is what `sent` carried, so that it would go with its id. */
export const repeatsPress = (sent: PressData | null, wanted: Wanted | null) =>
  !!sent && !!wanted && sameData(sent, canonical(wanted));

/** What «Another variant» would send; null without a draft, or without the photo it was made from. */
export function variantOf(
  { info, madeFrom, typedName }: Pick<State, 'info' | 'madeFrom' | 'typedName'>,
  categoryId: string,
  productId?: string
): Wanted | null {
  const draft = info?.draft;
  if (!draft) return null;
  const forProduct = productId === undefined ? {} : { productId };
  if (draft.source === 'text') {
    // The name typed under a draft is that of a new product; an own product has its name already.
    const typed =
      productId === undefined && typedName?.token === draft.token ? typedName.value : '';
    const name = isBlank(typed) ? draft.name : typed;
    return { form: 'text', categoryId, name, hint: '', photo: null, ...forProduct };
  }
  const source = madeFrom?.token === draft.token ? madeFrom.data : null;
  return source?.photo
    ? {
        form: 'photo',
        categoryId,
        name: '',
        hint: source.hint,
        photo: source.photo,
        ...forProduct,
      }
    : null;
}

/** The same picture chosen twice is two objects with the same bytes. */
async function sameBytes(a: Blob, b: Blob) {
  if (a.size !== b.size) return false;
  const [one, two] = await Promise.all([a.arrayBuffer(), b.arrayBuffer()]);
  const other = new Uint8Array(two);
  return new Uint8Array(one).every((byte, index) => byte === other[index]);
}

const revoke = (form: Form) => {
  if (form.photo) URL.revokeObjectURL(form.photo.url);
};

/** The fields show what was sent, so that it can be sent again as it was. */
function showing(form: Form, data: PressData): Form {
  let { photo } = form;
  if (data.photo && photo?.blob !== data.photo) {
    revoke(form);
    photo = { blob: data.photo, url: URL.createObjectURL(data.photo) };
  }
  return {
    mode: data.form,
    name: data.form === 'text' ? data.name : form.name,
    hint: data.form === 'photo' ? data.hint : form.hint,
    photo,
  };
}

/**
 * The fields of a screen that has not sent what is at hand (AGE-2090): what may be sent again from
 * this very screen, else the name of its product, else nothing. The words of one product are never
 * left for another one.
 */
function fieldsOf({ form, retry, screen }: Pick<State, 'form' | 'retry' | 'screen'>): Form {
  revoke(form);
  const empty = { ...emptyForm(), name: screen?.name ?? '' };
  return retry && retry.productId === screen?.productId ? showing(empty, retry) : empty;
}

export const usePersonalPicture = create<State & Actions>((set, get) => {
  /** A press that was waited for may belong to a screen that has been left. */
  function settled(data: PressData) {
    const state = get();
    if (state.screen?.productId !== data.productId) set({ form: fieldsOf(state) });
  }

  function settle(data: PressData, answer: Exclude<PressAnswer, { kind: 'lost' | 'running' }>) {
    const over = { press: null, retry: null, outcomeUnknown: false };
    switch (answer.kind) {
      case 'stored':
        if (answer.state === 'draft') {
          const { draft } = answer;
          const info = get().info;
          set({
            ...over,
            problem: null,
            saveProblem: null,
            unsavedToken: null,
            typedName: null,
            editing: false,
            arrived: draft.token,
            madeFrom: { token: draft.token, data },
            info: info
              ? { ...info, draft }
              : { enabled: true, draft, attempts: null, usedUp: null },
          });
        } else {
          const code = {
            saved: 'already_saved',
            replaced: 'personal_draft_replaced',
            expired: 'personal_draft_expired',
            gone: 'personal_saved_gone',
          }[answer.state];
          set({ ...over, problem: { code } });
        }
        break;
      case 'failed':
        set({ ...over, problem: { code: 'failed', counted: answer.counted } });
        break;
      case 'refused': {
        const { code, counted } = answer.problem;
        const called = counted !== undefined || AFTER_A_CALL.has(code);
        // A refusal of a repeat that made no call says nothing about the request before it.
        const unknown = get().outcomeUnknown && !called;
        set({
          press: null,
          retry: called || (code === 'personal_press_invalid' && !unknown) ? null : data,
          outcomeUnknown: unknown,
          problem: { ...answer.problem, productId: data.productId },
        });
        break;
      }
      case 'signed_out':
        set({ press: null, retry: data, problem: { code: 'signed_out' } });
        break;
    }
  }

  /**
   * Asks what became of a press until it is known or the patience ends. It never pays. Only an answer
   * about the press takes it out of the memory. "No record" is not one, at any time: its request may
   * still write it, so it counts as no answer and the person decides (changeOrRetry). And what was
   * once heard to be running stays running.
   */
  async function follow(started: number, data: PressData, why: 'lost' | 'running', atOnce = false) {
    let kind = why;
    let asked = 0;
    let first = atOnce;
    for (;;) {
      set({ press: { data, phase: 'checking', why: kind } });
      const pauses = kind === 'running' ? RUNNING_PAUSES_MS : LOST_PAUSES_MS;
      if (asked >= pauses.length) break;
      await pause(first ? 0 : pauses[asked]);
      first = false;
      asked += 1;
      if (started !== epoch) return;
      const answer = await askOutcome(data);
      if (started !== epoch) return;
      if (answer.kind === 'lost') continue;
      if (answer.kind === 'running') {
        if (kind !== 'running') asked = 0;
        kind = 'running';
        continue;
      }
      if (answer.kind === 'signed_out') {
        // The question was not let in, which says nothing about the press.
        set({
          press: { data, phase: 'unconfirmed', why: kind },
          problem: { code: 'signed_out' },
        });
        return;
      }
      settle(data, answer);
      settled(data);
      return get().load();
    }
    set({ press: { data, phase: 'unconfirmed', why: kind } });
    return get().load();
  }

  async function send(asWritten: Wanted) {
    // Before the first await, so that a second tap finds the press of the first one.
    if (get().press || get().saving) return;
    const { retry, outcomeUnknown } = get();
    const wanted = canonical(asWritten);
    const repeated = retry && sameData(retry, wanted) ? retry.id : null;
    const data = { ...wanted, id: repeated ?? crypto.randomUUID() };
    const started = epoch;
    set({
      press: { data, phase: 'sending', why: null },
      // A new id is a new press that the person made knowing the warning.
      outcomeUnknown: outcomeUnknown && !!repeated,
      problem: null,
      saveProblem: null,
      saved: null,
      arrived: null,
    });
    const answer = await sendPress(data);
    if (started !== epoch) return;
    if (answer.kind === 'lost') return follow(started, data, 'lost');
    if (answer.kind === 'running') return follow(started, data, 'running');
    settle(data, answer);
    settled(data);
    return get().load();
  }

  return {
    ...initial(),

    observeOwner(userId) {
      if (userId === owner) return;
      const before = owner;
      owner = userId;
      if (before === null) return;
      epoch += 1;
      photoRequest += 1;
      revoke(get().form);
      set(initial());
    },

    async load() {
      const started = epoch;
      const request = (infoRequest += 1);
      const info = await fetchInfo();
      if (started !== epoch || request !== infoRequest) return;
      if (info === 'signed_out') {
        set({ problem: { code: 'signed_out' } });
        return;
      }
      // Without a connection the window keeps what it knew; it says itself that it cannot search.
      if (info === 'offline') return;
      if (!info) {
        set({ infoFailed: true });
        return;
      }
      const kept = get().info?.draft ?? null;
      set({
        infoFailed: false,
        offered: get().offered || info.enabled || !!info.draft,
        // A save without an answer keeps its draft on the screen, to be repeated.
        info:
          !info.draft && kept && kept.token === get().unsavedToken
            ? { ...info, draft: kept }
            : info,
      });
    },

    setMode: (mode) => set((state) => ({ form: { ...state.form, mode }, problem: null })),
    setName: (name) =>
      set((state) => ({
        form: { ...state.form, name },
        // An error about the old words is over; the others stay until the next press.
        problem:
          state.problem?.code === 'personal_exact_card' ||
          state.problem?.code === 'personal_name_invalid'
            ? null
            : state.problem,
      })),
    setHint: (hint) => set((state) => ({ form: { ...state.form, hint } })),
    setEditing: (editing) => set({ editing, problem: null, saveProblem: null }),

    async choosePhoto(file) {
      const started = epoch;
      const request = (photoRequest += 1);
      set({ preparing: true, problem: null, saveProblem: null });
      const reduced = await reduceModelPhoto(file);
      // The last chosen file wins.
      if (started !== epoch || request !== photoRequest) return;
      if ('issue' in reduced) {
        set({ preparing: false, problem: { code: reduced.issue } });
        return;
      }
      // The photo of an earlier press keeps its id when it is chosen again.
      const sent = get().retry?.photo;
      const blob = sent && (await sameBytes(sent, reduced.blob)) ? sent : reduced.blob;
      if (started !== epoch || request !== photoRequest) return;
      const { form } = get();
      revoke(form);
      set({
        preparing: false,
        form: { ...form, photo: { blob, url: URL.createObjectURL(blob) } },
      });
    },

    setTypedName(value) {
      const token = get().info?.draft?.token;
      if (token) set({ typedName: { token, value }, saveProblem: null });
    },

    async startPress(categoryId, productId) {
      const { form, preparing } = get();
      if (preparing || (form.mode === 'text' ? isBlank(form.name) : !form.photo)) return;
      await send({
        ...(form.mode === 'text'
          ? { form: 'text', categoryId, name: form.name, hint: '', photo: null }
          : { form: 'photo', categoryId, name: '', hint: form.hint, photo: form.photo!.blob }),
        productId,
      });
    },

    async another(categoryId, productId) {
      const state = get();
      if (!state.info?.draft) return;
      const variant = variantOf(state, categoryId, productId);
      if (variant) {
        await send(variant);
      } else {
        // The photo of this draft is not kept anywhere, so it has to be chosen again.
        set({
          editing: true,
          form: { ...state.form, mode: 'photo' },
          problem: { code: 'need_photo' },
        });
      }
    },

    async check() {
      const { press, saving } = get();
      if (press?.phase !== 'unconfirmed' || saving) return;
      set({ problem: null });
      await follow(epoch, press.data, press.why ?? 'lost', true);
    },

    changeOrRetry() {
      const { press, saving, form } = get();
      // What is known to be running is waited for.
      if (press?.phase !== 'unconfirmed' || press.why !== 'lost' || saving) return;
      const { data } = press;
      const { screen } = get();
      set({
        press: null,
        retry: data,
        outcomeUnknown: true,
        problem: null,
        // On the screen of another product the press is left, and its words stay with it.
        form:
          screen?.productId === data.productId
            ? showing(form, data)
            : fieldsOf({ form, retry: data, screen }),
      });
    },

    async save(categoryId, rejected) {
      const { info, typedName, saving, press } = get();
      const draft = info?.draft;
      if (!draft || saving || (press && press.phase !== 'unconfirmed')) return null;
      const name = (typedName?.token === draft.token ? typedName.value : draft.name).trim();
      if (!name) return null;
      const started = epoch;
      set({ saving: true, saveProblem: null });
      const body = { token: draft.token, name, categoryId, rejected };
      let answer = await sendSave(body);
      if (answer.kind === 'lost' && started === epoch) {
        // The same token gives the same product, so it is safe to ask once more.
        await pause(SAVE_REPEAT_PAUSE_MS);
        if (started === epoch) answer = await sendSave(body);
      }
      if (started !== epoch) return null;

      if (answer.kind === 'saved') {
        // While the outcome of a press is not known, what it sent is kept to be sent again.
        const pending = get().outcomeUnknown;
        if (!pending) revoke(get().form);
        const now = get().info;
        set({
          saving: false,
          unsavedToken: null,
          saved: answer.product,
          problem: null,
          retry: pending ? get().retry : null,
          madeFrom: null,
          typedName: null,
          editing: false,
          arrived: null,
          form: pending ? get().form : emptyForm(),
          info: now && { ...now, draft: null },
        });
        void get().load();
        return answer.product;
      }
      if (answer.kind === 'lost') {
        set({
          saving: false,
          unsavedToken: draft.token,
          saveProblem: { code: 'save_unconfirmed' },
        });
        return null;
      }
      const problem = answer.kind === 'signed_out' ? { code: 'signed_out' } : answer.problem;
      const draftIsOver = [
        'personal_draft_expired',
        'personal_draft_replaced',
        'personal_saved_gone',
        'personal_press_invalid',
      ].includes(problem.code);
      const now = get().info;
      set({
        saving: false,
        unsavedToken: null,
        saveProblem: problem,
        ...(draftIsOver && { info: now && { ...now, draft: null } }),
      });
      if (draftIsOver) await get().load();
      return null;
    },

    dismissSaved: () => set({ saved: null }),

    openFor(productId, name) {
      const { press, problem } = get();
      set({
        screen: { productId, name },
        editing: false,
        saveProblem: null,
        // A product that was found gone is still to be told.
        problem: problem?.code === 'personal_product_gone' ? problem : null,
      });
      // What is being sent stays in the fields.
      if (!press) set({ form: fieldsOf(get()) });
    },

    closeFor() {
      set({ screen: null });
      if (!get().press) set({ form: fieldsOf(get()) });
    },

    forgetDraft(token) {
      const { info, madeFrom, typedName, arrived } = get();
      if (info?.draft?.token !== token) return;
      set({
        info: { ...info, draft: null },
        madeFrom: madeFrom?.token === token ? null : madeFrom,
        typedName: typedName?.token === token ? null : typedName,
        arrived: arrived === token ? null : arrived,
      });
    },
  };
});

/** Empties everything, for tests only. */
export function resetPersonalPicture() {
  epoch += 1;
  owner = null;
  usePersonalPicture.setState(initial());
}
