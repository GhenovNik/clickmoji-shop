import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import type { ListData } from './useShoppingListItems';

type Intent = {
  revision: number;
  desired: boolean;
  epoch: number;
  cancelled: boolean;
  state: 'queued' | 'delivering' | 'confirmed' | 'exhausted' | 'permanent';
  settledGeneration: number;
  cycles: number;
  execute: (dispatch: () => Promise<Response>) => Promise<Response>;
  reportFailure: (error: unknown, owns: () => boolean) => Promise<void>;
  reconcileRearm: (owns: () => boolean) => Promise<void>;
  acquireRearm: () => (() => void) | undefined;
  releaseRearm?: () => void;
  watchRearm: (callback: () => void) => () => void;
  wakeOnline?: () => void;
  cancelPending?: () => void;
  pendingRearm?: (confirmedByRead?: boolean) => void;
  resolve: (result: 'ack' | 'cancelled') => void;
  reject: (error: unknown) => void;
};
type ItemState = {
  baseline: boolean;
  baselineGeneration: number;
  lastAckedRevision: number;
  current: Intent;
  queue: Intent[];
  running: boolean;
  active?: Intent;
  finishing: Set<Intent>;
  wake?: () => void;
};
type Read = { generation: number; epoch: number; listId: string };

const stores = new WeakMap<QueryClient, PurchaseIntentStore>();
const reads = new WeakMap<object, Read>();
const RETRY_DELAYS = [1000, 2000, 4000];

export function purchaseIntentStore(client: QueryClient) {
  let store = stores.get(client);
  if (!store) {
    store = new PurchaseIntentStore(client);
    stores.set(client, store);
  }
  return store;
}

export class PurchaseIntentStore {
  private epoch = 0;
  private identity: string | null | undefined;
  private sessionCheck?: { done: Promise<void>; resolve: () => void };
  private generation = 0;
  private appliedReads = new Map<string, number>();
  private appliedReadData = new WeakMap<ListData, Read>();
  private revision = 0;
  private lists = new Map<string, Map<string, ItemState>>();
  private online = onlineManager.isOnline();
  private resettingSession = false;
  private providerActive = false;
  private unsubscribeOnline?: () => void;
  private unsubscribeCache?: () => void;

  constructor(private client: QueryClient) {}

  activate() {
    if (this.unsubscribeOnline) return;
    this.online = onlineManager.isOnline();
    this.unsubscribeOnline = onlineManager.subscribe((online) => {
      const edge = !this.online && online;
      this.online = online;
      for (const [listId, items] of this.lists) {
        for (const [itemId, item] of items) {
          const intent = item.current;
          if (edge && intent.state === 'exhausted' && intent.epoch === this.epoch) {
            if (!intent.cancelPending) {
              let needsRead = false;
              const tryRearm = (confirmedByRead = false) => {
                if (
                  !this.valid(intent) ||
                  item.current !== intent ||
                  intent.state !== 'exhausted' ||
                  this.lists.get(listId)?.get(itemId) !== item
                ) {
                  this.clearPendingRearm(intent);
                  return;
                }
                const data = this.client.getQueryData<ListData>(queryKeys.list(listId));
                if (!data?.items.some((row) => row.id === itemId)) {
                  needsRead = true;
                  return;
                }
                if (needsRead && !confirmedByRead) return;
                needsRead = false;
                if (!this.online) return;
                const release = intent.acquireRearm();
                if (!release) return;
                this.clearPendingRearm(intent);
                intent.releaseRearm = release;
                intent.state = 'queued';
                intent.cycles++;
                item.queue.push(intent);
                this.run(listId, itemId, item);
              };
              intent.pendingRearm = tryRearm;
              intent.cancelPending = intent.watchRearm(() => tryRearm());
              tryRearm();
            } else {
              // A pending edge also gets another opportunity when connectivity returns.
              intent.pendingRearm?.();
            }
          }
        }
      }
    });
    this.unsubscribeCache = this.client.getQueryCache().subscribe((event) => {
      if (this.resettingSession || event.query.queryKey[0] !== 'list') return;
      const listId = String(event.query.queryKey[1]);
      const items = this.lists.get(listId);
      if (event.type === 'updated' && event.action.type === 'success' && !event.action.manual) {
        const data = event.action.data as ListData | undefined;
        const read = data && this.appliedReadData.get(data);
        if (items && data && read?.epoch === this.epoch && read.listId === listId) {
          const present = new Set(data.items.map((row) => row.id));
          for (const [id, item] of items) {
            const intent = item.current;
            if (present.has(id)) {
              if (
                read.generation > intent.settledGeneration &&
                read.generation >= item.baselineGeneration
              )
                intent.pendingRearm?.(true);
            } else if (
              read.generation > intent.settledGeneration &&
              read.generation > item.baselineGeneration &&
              (intent.state === 'confirmed' || intent.state === 'exhausted')
            ) {
              this.clearPendingRearm(intent);
              items.delete(id);
            } else {
              intent.pendingRearm?.();
            }
          }
          if (!items.size) this.lists.delete(listId);
        }
      }
      if (event.type === 'removed') {
        for (const [id, item] of items ?? []) {
          item.current.pendingRearm?.();
          if (
            item.current.state === 'permanent' &&
            !item.running &&
            !item.finishing.size &&
            !item.current.cancelPending &&
            !item.current.releaseRearm
          )
            items?.delete(id);
        }
        if (!items?.size) {
          this.lists.delete(listId);
          this.appliedReads.delete(listId);
        }
        if (
          !this.providerActive &&
          !this.lists.size &&
          !this.client
            .getQueryCache()
            .getAll()
            .some((query) => query.queryKey[0] === 'list')
        ) {
          this.dispose();
        }
      }
    });
  }

  retainProvider() {
    this.providerActive = true;
    this.activate();
  }

  private clearPendingRearm(intent: Intent) {
    intent.cancelPending?.();
    intent.cancelPending = undefined;
    intent.pendingRearm = undefined;
  }

  private cancelItem(item: ItemState) {
    this.clearPendingRearm(item.current);
    for (const intent of [item.active, ...item.queue, ...item.finishing]) {
      if (!intent) continue;
      intent.cancelled = true;
      intent.wakeOnline?.();
      intent.resolve('cancelled');
      intent.releaseRearm?.();
      intent.releaseRearm = undefined;
    }
    item.queue.length = 0;
    item.wake?.();
  }

  dispose() {
    this.providerActive = false;
    this.unsubscribeOnline?.();
    this.unsubscribeOnline = undefined;
    this.unsubscribeCache?.();
    this.unsubscribeCache = undefined;
    this.epoch++;
    for (const items of this.lists.values())
      for (const item of items.values()) {
        this.cancelItem(item);
      }
    this.lists.clear();
    this.appliedReads.clear();
    this.endSessionCheck();
  }

  suspendSession(cancelReads = true) {
    if (!this.sessionCheck) {
      let resolve!: () => void;
      const done = new Promise<void>((resume) => {
        resolve = resume;
      });
      this.sessionCheck = { done, resolve };
    }
    if (cancelReads) void this.client.cancelQueries();
  }

  private endSessionCheck() {
    const check = this.sessionCheck;
    this.sessionCheck = undefined;
    check?.resolve();
  }

  sessionOwner() {
    const epoch = this.epoch;
    return () => epoch === this.epoch;
  }

  get sessionVerified() {
    return !this.sessionCheck && this.identity !== null;
  }

  async waitForSession(owns: () => boolean) {
    while (owns() && this.sessionCheck) await this.sessionCheck.done;
  }

  observeSession(status: string, id: string | null) {
    if (status === 'loading') {
      this.suspendSession();
      return;
    }
    const identity = status === 'authenticated' ? id : null;
    if (this.identity === undefined) {
      this.identity = identity;
      this.endSessionCheck();
      return;
    }
    if (identity !== this.identity) {
      this.identity = identity;
      this.epoch++;
      for (const items of this.lists.values()) {
        for (const item of items.values()) {
          this.cancelItem(item);
        }
      }
      this.lists.clear();
      this.appliedReads.clear();
      this.resettingSession = true;
      try {
        this.client.removeQueries({ queryKey: queryKeys.listPrefix() });
      } finally {
        this.resettingSession = false;
      }
    }
    if (this.sessionCheck) {
      this.endSessionCheck();
      // Other mutations may depend on TanStack's native resume after a provider detach.
      void this.client.resumePausedMutations();
    }
  }

  beginRead(listId: string): Read {
    return { listId, generation: ++this.generation, epoch: this.epoch };
  }

  tagRead(data: ListData, read: Read) {
    if (read.epoch !== this.epoch) throw new Error('Session changed during list read');
    reads.set(data, read);
    return data;
  }

  applyRead(old: ListData | undefined, data: ListData): ListData {
    const read = reads.get(data);
    if (!read) return data;
    if (read.epoch !== this.epoch) return old ?? data;
    this.appliedReads.set(
      read.listId,
      Math.max(read.generation, this.appliedReads.get(read.listId) ?? 0)
    );
    const items = this.lists.get(read.listId);
    if (!items) return data;
    const applied = {
      ...data,
      items: data.items.map((row) => {
        const item = items.get(row.id);
        if (!item) return row;
        const intent = item.current;
        const canUpdate = read.generation > item.baselineGeneration;
        if (
          canUpdate &&
          (intent.state !== 'confirmed' || read.generation > intent.settledGeneration)
        ) {
          item.baseline = row.isPurchased;
          item.baselineGeneration = read.generation;
        }
        if (
          intent.state === 'confirmed' &&
          read.generation > intent.settledGeneration &&
          canUpdate
        ) {
          item.current.state = 'permanent';
        }
        return {
          ...row,
          isPurchased: intent.state === 'permanent' ? item.baseline : intent.desired,
        };
      }),
    };
    this.appliedReadData.set(applied, read);
    return applied;
  }

  toggle(
    listId: string,
    itemId: string,
    execute: Intent['execute'],
    reportFailure: Intent['reportFailure'],
    reconcileRearm: Intent['reconcileRearm'],
    acquireRearm: Intent['acquireRearm'],
    watchRearm: Intent['watchRearm']
  ): Promise<'ack' | 'cancelled'> {
    if (this.identity === null || this.sessionCheck) return Promise.resolve('cancelled');
    const data = this.client.getQueryData<ListData>(queryKeys.list(listId));
    const row = data?.items.find((item) => item.id === itemId);
    if (!row) return Promise.resolve('cancelled');
    let items = this.lists.get(listId);
    if (!items) this.lists.set(listId, (items = new Map()));
    let item = items.get(itemId);
    let resolve!: (result: 'ack' | 'cancelled') => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<'ack' | 'cancelled'>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    let settled = false;
    const settleOnce = (result: 'ack' | 'cancelled') => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const intent: Intent = {
      revision: ++this.revision,
      desired: !(item && item.current.state !== 'permanent'
        ? item.current.desired
        : row.isPurchased),
      epoch: this.epoch,
      cancelled: false,
      state: 'queued',
      settledGeneration: 0,
      cycles: 0,
      execute,
      reportFailure,
      reconcileRearm,
      acquireRearm,
      watchRearm,
      resolve: settleOnce,
      reject: rejectOnce,
    };
    if (!item) {
      item = {
        baseline: row.isPurchased,
        baselineGeneration: this.appliedReads.get(listId) ?? 0,
        lastAckedRevision: 0,
        current: intent,
        queue: [],
        running: false,
        finishing: new Set(),
      };
      items.set(itemId, item);
    }
    this.clearPendingRearm(item.current);
    item.current = intent;
    item.queue.push(intent);
    this.write(listId, itemId, intent.desired);
    item.wake?.();
    this.run(listId, itemId, item);
    return promise;
  }

  hasUnacknowledgedIntents(listId: string) {
    for (const { current } of this.lists.get(listId)?.values() ?? []) {
      if (
        current.state === 'queued' ||
        current.state === 'delivering' ||
        current.state === 'exhausted'
      )
        return true;
    }
    return false;
  }

  overlay(listId: string, row: ListData['items'][number]) {
    const intent = this.lists.get(listId)?.get(row.id)?.current;
    return intent && intent.state !== 'permanent' ? { ...row, isPurchased: intent.desired } : row;
  }

  private write(listId: string, itemId: string, value: boolean) {
    this.client.setQueryData<ListData>(
      queryKeys.list(listId),
      (old) =>
        old && {
          ...old,
          items: old.items.map((row) => (row.id === itemId ? { ...row, isPurchased: value } : row)),
        }
    );
  }

  private valid(intent: Intent) {
    return !intent.cancelled && intent.epoch === this.epoch;
  }

  private waitForOnline(intent: Intent) {
    return new Promise<void>((resolve) => {
      const unsubscribe = onlineManager.subscribe((online) => {
        if (online) wake();
      });
      const wake = () => {
        unsubscribe();
        intent.wakeOnline = undefined;
        resolve();
      };
      intent.wakeOnline = wake;
    });
  }

  private async wait(item: ItemState, ms: number) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        item.wake = undefined;
        resolve();
      }, ms);
      item.wake = () => {
        clearTimeout(timer);
        item.wake = undefined;
        resolve();
      };
    });
  }

  private finishInBackground(item: ItemState, intent: Intent, finish: () => Promise<void>) {
    item.finishing.add(intent);
    void (async () => {
      try {
        await finish();
      } catch {
        // A failed read or report must still release the lease.
      } finally {
        intent.releaseRearm?.();
        intent.releaseRearm = undefined;
        item.finishing.delete(intent);
      }
    })();
  }

  private run(listId: string, itemId: string, item: ItemState) {
    if (item.running) return;
    item.running = true;
    void (async () => {
      while (item.queue.length) {
        const intent = item.queue.shift()!;
        item.active = intent;
        let failure: unknown;
        for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
          const ownsDispatch = () =>
            this.valid(intent) &&
            ((intent.cycles === 0 && attempt === 0) || item.current === intent);
          while (ownsDispatch() && this.sessionCheck) await this.sessionCheck.done;
          if (!ownsDispatch()) break;
          intent.state = 'delivering';
          try {
            let response: Response;
            try {
              response = await intent.execute(async () => {
                while (ownsDispatch()) {
                  if (this.sessionCheck) await this.sessionCheck.done;
                  else if (!onlineManager.isOnline()) await this.waitForOnline(intent);
                  else break;
                }
                if (!ownsDispatch()) throw new Error('Intent no longer owns dispatch');
                return fetch(`/api/lists/${listId}/items/${itemId}`, {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ isPurchased: intent.desired }),
                });
              });
            } catch (error) {
              throw { retryable: true, cause: error };
            }
            if (response.status < 200 || response.status >= 300)
              throw {
                retryable:
                  response.status === 408 ||
                  response.status === 429 ||
                  (response.status >= 500 && response.status <= 599),
                status: response.status,
              };
            if (this.valid(intent)) {
              if (intent.revision >= item.lastAckedRevision) {
                item.lastAckedRevision = intent.revision;
                item.baseline = intent.desired;
                item.baselineGeneration = ++this.generation;
              }
              if (item.current === intent) {
                intent.state = 'confirmed';
                intent.settledGeneration = this.generation;
              }
            }
            failure = undefined;
            break;
          } catch (error) {
            failure = error;
            if (!this.valid(intent) || item.current !== intent) break;
            if (!(error as { retryable?: boolean }).retryable) {
              intent.state = 'permanent';
              this.write(listId, itemId, item.baseline);
              break;
            }
            if (attempt === RETRY_DELAYS.length) {
              intent.state = 'exhausted';
              intent.settledGeneration = ++this.generation;
              break;
            }
            await this.wait(item, RETRY_DELAYS[attempt]);
          }
        }
        if (failure && this.valid(intent) && item.current === intent) {
          this.finishInBackground(item, intent, async () => {
            try {
              await intent.reportFailure(
                failure,
                () => this.valid(intent) && item.current === intent
              );
            } finally {
              if (intent.cycles > 0) intent.resolve('ack');
              else intent.reject({ reported: true });
            }
          });
          continue;
        }
        intent.resolve(this.valid(intent) ? 'ack' : 'cancelled');
        if (!failure && intent.cycles > 0 && this.valid(intent) && item.current === intent) {
          // The required read keeps the row lease, while the next purchase can take the PUT slot.
          this.finishInBackground(item, intent, () =>
            intent.reconcileRearm(() => this.valid(intent))
          );
          continue;
        }
        intent.releaseRearm?.();
        intent.releaseRearm = undefined;
      }
      item.active = undefined;
      item.running = false;
    })();
  }
}
