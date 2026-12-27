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
/** While there is no record yet and there may still be one; the last pause is repeated. */
export const NO_RECORD_PAUSES_MS = [1_000, 3_000, 8_000, 15_000];
export const SAVE_REPEAT_PAUSE_MS = 1_000;
/**
 * How long after the loss of the last answer a press may still write its record: the 60 s its route
 * can run, and 30 s to spare. Only a question asked after this may take "no record" as final.
 */
export const PRESS_SETTLED_MS = 90_000;

/** After these the attempt exists, so the next press is a new one with a new id. */
const AFTER_A_CALL = new Set(['personal_refused_by_rules', 'personal_no_picture']);

export type PressPhase = 'sending' | 'checking' | 'unconfirmed';
export type ActivePress = {
  data: PressData;
  phase: PressPhase;
  why: 'lost' | 'running' | null;
  /** When the last request of this id was learned to have no answer. */
  lostAt: number;
};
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
  startPress: (categoryId: string) => Promise<void>;
  another: (categoryId: string) => Promise<void>;
  check: () => Promise<void>;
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
  madeFrom: null,
  problem: null,
  typedName: null,
  saving: false,
  unsavedToken: null,
  saveProblem: null,
  saved: null,
  arrived: null,
});

/** The account the memory belongs to; nothing of one account is shown to the next. */
let owner: string | null = null;
/** Goes up when the memory is emptied, so that late answers of before are dropped. */
let epoch = 0;
let infoRequest = 0;
let photoRequest = 0;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const sameData = (a: PressData, b: Omit<PressData, 'id'>) =>
  a.form === b.form &&
  a.categoryId === b.categoryId &&
  a.name === b.name &&
  a.hint === b.hint &&
  a.photo === b.photo;

const revoke = (form: Form) => {
  if (form.photo) URL.revokeObjectURL(form.photo.url);
};

export const usePersonalPicture = create<State & Actions>((set, get) => {
  function settle(data: PressData, answer: Exclude<PressAnswer, { kind: 'lost' | 'running' }>) {
    const over = { press: null, retry: null };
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
        set({
          press: null,
          retry: called || code === 'personal_press_invalid' ? null : data,
          problem: answer.problem,
        });
        break;
      }
      case 'unknown_id':
        set({ press: null, retry: data, problem: { code: 'not_received' } });
        break;
      case 'signed_out':
        set({ press: null, retry: data, problem: { code: 'signed_out' } });
        break;
    }
  }

  /**
   * Asks what became of a press until it is known or the patience ends. It never pays. A press leaves
   * the memory only with an answer about it: "no record" asked before PRESS_SETTLED_MS says nothing,
   * since its request may still write one, and a second id would then pay twice.
   */
  async function follow(
    started: number,
    data: PressData,
    why: 'lost' | 'running',
    lostAt: number,
    atOnce = false
  ) {
    let kind = why;
    let noRecord = false;
    let asked = 0;
    let first = atOnce;
    for (;;) {
      const press = { data, why: kind, lostAt };
      set({ press: { ...press, phase: 'checking' } });
      // These end with the time itself, not with a number of questions.
      const wait = noRecord
        ? Math.max(
            NO_RECORD_PAUSES_MS[0],
            Math.min(
              NO_RECORD_PAUSES_MS[Math.min(asked, NO_RECORD_PAUSES_MS.length - 1)],
              lostAt + PRESS_SETTLED_MS - Date.now()
            )
          )
        : (kind === 'running' ? RUNNING_PAUSES_MS : LOST_PAUSES_MS)[asked];
      if (wait === undefined) break;
      await pause(first ? 0 : wait);
      first = false;
      asked += 1;
      if (started !== epoch) return;
      const sentAt = Date.now();
      const answer = await askOutcome(data);
      if (started !== epoch) return;
      const early = answer.kind === 'unknown_id' && sentAt - lostAt < PRESS_SETTLED_MS;
      if (answer.kind === 'lost' || answer.kind === 'running' || early) {
        const next = answer.kind === 'running' ? 'running' : early ? 'lost' : kind;
        // Another kind of answer starts its own patience.
        if (early !== noRecord || next !== kind) asked = 0;
        noRecord = early;
        kind = next;
        continue;
      }
      if (answer.kind === 'signed_out') {
        // The question was not let in, which says nothing about the press.
        set({
          press: { ...press, phase: 'unconfirmed' },
          problem: { code: 'signed_out' },
        });
        return;
      }
      settle(data, answer);
      return get().load();
    }
    set({ press: { data, phase: 'unconfirmed', why: kind, lostAt } });
    return get().load();
  }

  async function send(wanted: Omit<PressData, 'id'>) {
    // Before the first await, so that a second tap finds the press of the first one.
    if (get().press || get().saving) return;
    const { retry } = get();
    const data = {
      ...wanted,
      id: retry && sameData(retry, wanted) ? retry.id : crypto.randomUUID(),
    };
    const started = epoch;
    set({
      press: { data, phase: 'sending', why: null, lostAt: 0 },
      problem: null,
      saveProblem: null,
      saved: null,
      arrived: null,
    });
    const answer = await sendPress(data);
    if (started !== epoch) return;
    if (answer.kind === 'lost' || answer.kind === 'running') {
      return follow(started, data, answer.kind, Date.now());
    }
    settle(data, answer);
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
      const { form } = get();
      revoke(form);
      set({
        preparing: false,
        form: { ...form, photo: { blob: reduced.blob, url: URL.createObjectURL(reduced.blob) } },
      });
    },

    setTypedName(value) {
      const token = get().info?.draft?.token;
      if (token) set({ typedName: { token, value }, saveProblem: null });
    },

    async startPress(categoryId) {
      const { form, preparing } = get();
      const name = form.name.replace(/\s+/g, ' ').trim();
      if (preparing || (form.mode === 'text' ? !name : !form.photo)) return;
      await send(
        form.mode === 'text'
          ? { form: 'text', categoryId, name, hint: '', photo: null }
          : { form: 'photo', categoryId, name: '', hint: form.hint.trim(), photo: form.photo!.blob }
      );
    },

    async another(categoryId) {
      const { info, madeFrom, typedName, form } = get();
      const draft = info?.draft;
      if (!draft) return;
      const source = madeFrom?.token === draft.token ? madeFrom.data : null;
      const typed = typedName?.token === draft.token ? typedName.value.trim() : '';
      if (draft.source === 'text') {
        const name = typed || draft.name;
        await send({ form: 'text', categoryId, name, hint: '', photo: null });
      } else if (source?.photo) {
        await send({
          form: 'photo',
          categoryId,
          name: '',
          hint: source.hint,
          photo: source.photo,
        });
      } else {
        // The photo of this draft is not kept anywhere, so it has to be chosen again.
        set({
          editing: true,
          form: { ...form, mode: 'photo' },
          problem: { code: 'need_photo' },
        });
      }
    },

    async check() {
      const { press, saving } = get();
      if (press?.phase !== 'unconfirmed' || saving) return;
      set({ problem: null });
      await follow(epoch, press.data, press.why ?? 'lost', press.lostAt, true);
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
        revoke(get().form);
        const now = get().info;
        set({
          saving: false,
          unsavedToken: null,
          saved: answer.product,
          problem: null,
          retry: null,
          madeFrom: null,
          typedName: null,
          editing: false,
          arrived: null,
          form: emptyForm(),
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
  };
});

/** Empties everything, for tests only. */
export function resetPersonalPicture() {
  epoch += 1;
  owner = null;
  usePersonalPicture.setState(initial());
}
