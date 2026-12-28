// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';

type UserRow = {
  isGuest?: boolean;
  id: string;
  email: string;
  name: string | null;
  password: string | null;
  googleSubject?: string | null;
  image: string | null;
  role: 'USER' | 'ADMIN';
  emailVerified: Date | null;
  createdProductsCount: number;
  createdAt: Date;
  updatedAt: Date;
};

type TokenRow = { id: string; email: string; token: string; expiresAt: Date; createdAt: Date };

type CategoryRow = { id: string; name: string; nameEn: string; emoji: string };

type ProductRow = {
  id: string;
  name: string;
  nameEn: string;
  emoji: string;
  isCustom: boolean;
  imageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages: Record<string, string> | null;
  categoryId: string;
  isGlobal: boolean;
  createdById: string | null;
  createdAt: Date;
  updatedAt: Date;
};

type VariantRow = {
  id: string;
  name: string;
  nameEn: string;
  emoji: string;
  imageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages: Record<string, string> | null;
  productId: string;
  createdById: string | null;
};

type ListRow = {
  id: string;
  name: string;
  isActive: boolean;
  userId: string;
  createdAt: Date;
  updatedAt: Date;
};

type ItemRow = {
  id: string;
  listId: string;
  productId: string;
  variantId: string | null;
  isPurchased: boolean;
  note: string | null;
  createdAt: Date;
  updatedAt: Date;
  purchasedAt: Date | null;
};

type FavoriteRow = {
  id: string;
  userId: string;
  productId: string;
  usageCount: number;
  createdAt: Date;
  updatedAt: Date;
};

type VariantFavoriteRow = {
  id: string;
  userId: string;
  variantId: string;
  usageCount: number;
  createdAt: Date;
  updatedAt: Date;
};

type HistoryRow = {
  id: string;
  userId: string;
  listId: string | null;
  listName: string;
  completedAt: Date;
  createdAt: Date;
};

type HistoryItemRow = {
  id: string;
  productWasOwn?: boolean;
  variantWasVisible?: boolean;
  historyId: string;
  productId: string | null;
  variantId: string | null;
  productName: string;
  productNameEn: string | null;
  productEmoji: string;
  productImageUrl: string | null;
  imageTextLocale: string | null;
  localizedImages: Record<string, string> | null;
  categoryName: string;
  categoryNameEn: string | null;
  isCustom: boolean;
  variantName: string | null;
  variantNameEn: string | null;
  variantEmoji: string | null;
  note: string | null;
  isPurchased: boolean;
  addedAt: Date;
  createdAt: Date;
};

const db = {
  users: [] as UserRow[],
  emailTokens: [] as TokenRow[],
  resetTokens: [] as TokenRow[],
  categories: [] as CategoryRow[],
  products: [] as ProductRow[],
  variants: [] as VariantRow[],
  lists: [] as ListRow[],
  items: [] as ItemRow[],
  favorites: [] as FavoriteRow[],
  variantFavorites: [] as VariantFavoriteRow[],
  histories: [] as HistoryRow[],
  historyItems: [] as HistoryItemRow[],
  aiUsage: [] as Array<{ userId: string }>,
  funnelEvents: [] as Array<{ id: string; userId: string | null }>,
};

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') {
      return (value as Record<string, unknown>[]).some((clause) => matches(row, clause));
    }
    if (key === 'AND') {
      return (value as Record<string, unknown>[]).every((clause) => matches(row, clause));
    }
    if (key === 'list') {
      const list = db.lists.find((l) => l.id === row.listId);
      return list
        ? matches(list as unknown as Record<string, unknown>, value as Record<string, unknown>)
        : false;
    }
    if (key === 'history') {
      const history = db.histories.find((h) => h.id === row.historyId);
      return history
        ? matches(history as unknown as Record<string, unknown>, value as Record<string, unknown>)
        : false;
    }
    if (key === 'product') {
      const product = db.products.find((p) => p.id === row.productId);
      return product
        ? matches(product as unknown as Record<string, unknown>, value as Record<string, unknown>)
        : false;
    }
    if (key === 'variant') {
      const variant = db.variants.find((v) => v.id === row.variantId);
      if (!variant) return false;
      const vWhere = value as Record<string, unknown>;
      if ('product' in vWhere) {
        const product = db.products.find((p) => p.id === variant.productId);
        return product
          ? matches(
              product as unknown as Record<string, unknown>,
              vWhere.product as Record<string, unknown>
            )
          : false;
      }
      return matches(variant as unknown as Record<string, unknown>, vWhere);
    }
    if (value && typeof value === 'object' && 'not' in value) {
      return row[key] !== value.not;
    }
    if (value && typeof value === 'object' && 'in' in value) {
      return (value.in as unknown[]).includes(row[key]);
    }
    if (value && typeof value === 'object' && 'lt' in value) {
      return (row[key] as Date) < (value.lt as Date);
    }
    return row[key] === value;
  });
}

function pickSelected<T extends Record<string, unknown>>(row: T, select?: Record<string, unknown>) {
  if (!select) return { ...row };
  const result: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(select)) {
    if (!spec) continue;
    result[key] = row[key];
  }
  return result;
}

function cascadeDeleteProducts(productIds: string[]) {
  if (productIds.length === 0) return;
  const idSet = new Set(productIds);
  const removedVariantIds = new Set(
    db.variants.filter((v) => idSet.has(v.productId)).map((v) => v.id)
  );
  db.products = db.products.filter((p) => !idSet.has(p.id));
  db.variants = db.variants.filter((v) => !idSet.has(v.productId));
  db.items = db.items.filter((i) => !idSet.has(i.productId));
  db.favorites = db.favorites.filter((f) => !idSet.has(f.productId));
  db.variantFavorites = db.variantFavorites.filter((vf) => !removedVariantIds.has(vf.variantId));
  db.historyItems = db.historyItems.map((hi) =>
    hi.productId && idSet.has(hi.productId) ? { ...hi, productId: null, variantId: null } : hi
  );
}

const doubles = vi.hoisted(() => ({
  requireUser: vi.fn(),
  onBeforePasswordUpdateTx: vi.fn<() => void | Promise<void>>(),
  onBeforeDeleteLock: vi.fn<() => void | Promise<void>>(),
  onAfterDeleteLock: vi.fn<() => void | Promise<void>>(),
  onAfterResetLock: vi.fn<() => void | Promise<void>>(),
  onBeforeUserDeleteMany: vi.fn<() => void | Promise<void>>(),
}));

type TxTraceEntry = { tx: number; table: string; op: string };
const txTrace: TxTraceEntry[] = [];

function snapshotDb() {
  return {
    users: db.users.map((row) => ({ ...row })),
    emailTokens: db.emailTokens.map((row) => ({ ...row })),
    resetTokens: db.resetTokens.map((row) => ({ ...row })),
    categories: db.categories.map((row) => ({ ...row })),
    products: db.products.map((row) => ({ ...row })),
    variants: db.variants.map((row) => ({ ...row })),
    lists: db.lists.map((row) => ({ ...row })),
    items: db.items.map((row) => ({ ...row })),
    favorites: db.favorites.map((row) => ({ ...row })),
    variantFavorites: db.variantFavorites.map((row) => ({ ...row })),
    histories: db.histories.map((row) => ({ ...row })),
    historyItems: db.historyItems.map((row) => ({ ...row })),
    aiUsage: db.aiUsage.map((row) => ({ ...row })),
    funnelEvents: db.funnelEvents.map((row) => ({ ...row })),
  };
}

function restoreDb(snapshot: ReturnType<typeof snapshotDb>) {
  db.users = snapshot.users;
  db.emailTokens = snapshot.emailTokens;
  db.resetTokens = snapshot.resetTokens;
  db.categories = snapshot.categories;
  db.products = snapshot.products;
  db.variants = snapshot.variants;
  db.lists = snapshot.lists;
  db.items = snapshot.items;
  db.favorites = snapshot.favorites;
  db.variantFavorites = snapshot.variantFavorites;
  db.histories = snapshot.histories;
  db.historyItems = snapshot.historyItems;
  db.aiUsage = snapshot.aiUsage;
  db.funnelEvents = snapshot.funnelEvents;
}

function deleteUserCascade(userId: string) {
  // Mirror Prisma/Postgres cascades and SetNull semantics.
  db.users = db.users.filter((u) => u.id !== userId);
  const deletedListIds = new Set(db.lists.filter((l) => l.userId === userId).map((l) => l.id));
  db.lists = db.lists.filter((l) => l.userId !== userId);
  db.items = db.items.filter((i) => !deletedListIds.has(i.listId));
  // ListHistory.listId is SetNull: another user history of a deleted list keeps its rows.
  db.histories = db.histories.map((h) =>
    h.listId && deletedListIds.has(h.listId) ? { ...h, listId: null } : h
  );
  db.favorites = db.favorites.filter((f) => f.userId !== userId);
  db.variantFavorites = db.variantFavorites.filter((vf) => vf.userId !== userId);
  const deletedHistoryIds = new Set(
    db.histories.filter((h) => h.userId === userId).map((h) => h.id)
  );
  db.histories = db.histories.filter((h) => h.userId !== userId);
  db.historyItems = db.historyItems.filter((hi) => !deletedHistoryIds.has(hi.historyId));
  db.aiUsage = db.aiUsage.filter((a) => a.userId !== userId);
  db.funnelEvents = db.funnelEvents.filter((e) => e.userId !== userId);
  // SetNull for Product.createdById on remaining products (e.g. global products).
  db.products = db.products.map((p) =>
    p.createdById === userId ? { ...p, createdById: null } : p
  );
}

vi.mock('@/lib/auth-guards', () => ({
  requireUser: doubles.requireUser,
}));

vi.mock('@/lib/auth-security', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth-security')>();
  return {
    ...actual,
    checkRateLimit: async () => ({ allowed: true, remaining: 10, resetAt: 0 }),
  };
});

vi.mock('@/lib/prisma', () => {
  let txSeq = 0;
  const userLockTails = new Map<string, Promise<void>>();
  const activeLockOwners = new Map<string, number>();

  async function acquireUserLock(
    lockKey: string,
    txId: number | undefined,
    txReleases: Array<() => void>
  ) {
    if (txId !== undefined && activeLockOwners.get(lockKey) === txId) {
      return;
    }
    const previous = userLockTails.get(lockKey);
    let releaseHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    const tail = (previous ?? Promise.resolve()).then(() => held);
    userLockTails.set(lockKey, tail);
    await (previous ?? Promise.resolve());
    if (txId !== undefined) {
      activeLockOwners.set(lockKey, txId);
    }
    const release = () => {
      if (txId !== undefined && activeLockOwners.get(lockKey) === txId) {
        activeLockOwners.delete(lockKey);
      }
      releaseHeld();
      if (userLockTails.get(lockKey) === tail) {
        userLockTails.delete(lockKey);
      }
    };
    if (txId !== undefined) {
      txReleases.push(release);
    } else {
      return release;
    }
  }

  function makeClient(txId?: number, txReleases: Array<() => void> = []) {
    const recordOp = (table: string, op: string) => {
      if (txId !== undefined) {
        txTrace.push({ tx: txId, table, op });
      }
    };

    const client = {
      user: {
        // A row without isGuest is an ordinary account, as the column default says.
        count: async ({ where }: { where: Record<string, unknown> }) =>
          db.users.filter((u) =>
            matches({ ...u, isGuest: u.isGuest ?? false } as Record<string, unknown>, where)
          ).length,
        findUnique: async ({
          where,
          select,
        }: {
          where: { id?: string; email?: string };
          select?: Record<string, unknown>;
        }) => {
          const user = db.users.find((u) =>
            where.id ? u.id === where.id : u.email === where.email
          );
          return user ? pickSelected(user, select) : null;
        },
        update: async ({
          where,
          data,
        }: {
          where: { id?: string; email?: string };
          data: Partial<UserRow>;
        }) => {
          recordOp('users', 'update');
          const target = db.users.find((u) =>
            where.id ? u.id === where.id : u.email === where.email
          );
          const release = target ? await acquireUserLock(target.id, txId, txReleases) : undefined;
          try {
            const user = db.users.find((u) =>
              where.id ? u.id === where.id : u.email === where.email
            );
            if (!user) throw new Error('User not found');
            Object.assign(user, data, { updatedAt: new Date() });
            return user;
          } finally {
            release?.();
          }
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Partial<UserRow>;
        }) => {
          recordOp('users', 'updateMany');
          await doubles.onBeforePasswordUpdateTx();
          const candidates = db.users.filter((u) => matches(u, where));
          const releases: Array<() => void> = [];
          for (const candidate of candidates) {
            const rel = await acquireUserLock(candidate.id, txId, txReleases);
            if (rel) releases.push(rel);
          }
          try {
            const matched = db.users.filter((u) => matches(u, where));
            for (const u of matched) {
              Object.assign(u, data, { updatedAt: new Date() });
            }
            return { count: matched.length };
          } finally {
            releases.forEach((rel) => rel());
          }
        },
        delete: async ({ where }: { where: { id: string } }) => {
          recordOp('users', 'delete');
          const release = await acquireUserLock(where.id, txId, txReleases);
          try {
            const user = db.users.find((u) => u.id === where.id);
            if (!user) throw new Error('User not found');
            deleteUserCascade(user.id);
            return user;
          } finally {
            release?.();
          }
        },
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          recordOp('users', 'deleteMany');
          await doubles.onBeforeUserDeleteMany();
          const lockId = typeof where.id === 'string' ? where.id : undefined;
          const release = lockId ? await acquireUserLock(lockId, txId, txReleases) : undefined;
          try {
            const matched = db.users.filter((u) => matches(u, where));
            for (const u of matched) {
              deleteUserCascade(u.id);
            }
            return { count: matched.length };
          } finally {
            release?.();
          }
        },
      },
      // Nobody here is in a family; the deletion of a member has tests on a real database.
      familyMember: { findUnique: async () => null },
      emailVerificationToken: {
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          recordOp('emailVerificationToken', 'deleteMany');
          const before = db.emailTokens.length;
          db.emailTokens = db.emailTokens.filter((row) => !matches(row, where));
          return { count: before - db.emailTokens.length };
        },
      },
      passwordResetToken: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => {
          recordOp('passwordResetToken', 'findFirst');
          return db.resetTokens.find((row) => matches(row, where)) ?? null;
        },
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          recordOp('passwordResetToken', 'deleteMany');
          const before = db.resetTokens.length;
          db.resetTokens = db.resetTokens.filter((row) => !matches(row, where));
          return { count: before - db.resetTokens.length };
        },
      },
      product: {
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          const rows = db.products.filter((p) => matches(p, where));
          return rows.map((p) => {
            const base = pickSelected(p, select);
            if (select?.category) {
              const cat = db.categories.find((c) => c.id === p.categoryId)!;
              base.category = pickSelected(
                cat,
                (select.category as { select?: Record<string, unknown> }).select
              );
            }
            if (select?.variants) {
              const vars = db.variants.filter((v) => v.productId === p.id);
              base.variants = vars.map((v) =>
                pickSelected(v, (select.variants as { select?: Record<string, unknown> }).select)
              );
            }
            return base;
          });
        },
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          recordOp('product', 'deleteMany');
          const toDelete = db.products.filter((p) => matches(p, where)).map((p) => p.id);
          cascadeDeleteProducts(toDelete);
          return { count: toDelete.length };
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: Record<string, unknown>;
          data: Partial<ProductRow>;
        }) => {
          recordOp('product', 'updateMany');
          const rows = db.products.filter((p) => matches(p, where));
          for (const row of rows) Object.assign(row, data, { updatedAt: new Date() });
          return { count: rows.length };
        },
        count: async ({ where }: { where: Record<string, unknown> }) =>
          db.products.filter((p) => matches(p, where)).length,
      },
      list: {
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          const lists = db.lists.filter((l) => matches(l, where));
          return lists.map((list) => {
            const base = pickSelected(list, select);
            const itemsSpec = select?.items as
              { where?: Record<string, unknown>; select?: Record<string, unknown> } | undefined;
            if (itemsSpec) {
              const listItems = db.items.filter(
                (item) =>
                  item.listId === list.id &&
                  (!itemsSpec.where ||
                    matches(item as unknown as Record<string, unknown>, itemsSpec.where))
              );
              base.items = listItems.map((item) => {
                const itemOut = pickSelected(item, itemsSpec.select);
                if (itemsSpec.select?.product) {
                  const prod = db.products.find((p) => p.id === item.productId)!;
                  const prodSelect = (
                    itemsSpec.select.product as { select?: Record<string, unknown> }
                  ).select;
                  const prodOut = pickSelected(prod, prodSelect);
                  if (prodSelect?.category) {
                    const cat = db.categories.find((c) => c.id === prod.categoryId)!;
                    prodOut.category = pickSelected(
                      cat,
                      (prodSelect.category as { select?: Record<string, unknown> }).select
                    );
                  }
                  itemOut.product = prodOut;
                }
                if (itemsSpec.select?.variant) {
                  const variant = item.variantId
                    ? (db.variants.find((v) => v.id === item.variantId) ?? null)
                    : null;
                  itemOut.variant = variant
                    ? pickSelected(
                        variant,
                        (itemsSpec.select.variant as { select?: Record<string, unknown> }).select
                      )
                    : null;
                }
                return itemOut;
              });
            }
            return base;
          });
        },
      },
      listHistory: {
        findFirst: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('listHistory', 'findFirst');
          const row = db.histories.find((h) =>
            matches(h as unknown as Record<string, unknown>, where)
          );
          return row ? pickSelected(row, select) : null;
        },
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          const histories = db.histories.filter((h) => matches(h, where));
          return histories.map((history) => {
            const base = pickSelected(history, select);
            const itemsSpec = select?.items as { select?: Record<string, unknown> } | undefined;
            if (itemsSpec) {
              base.items = db.historyItems
                .filter((hi) => hi.historyId === history.id)
                .map((hi) => pickSelected(hi, itemsSpec.select));
            }
            return base;
          });
        },
      },
      favorite: {
        findFirst: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('favorite', 'findFirst');
          const row = db.favorites.find((f) =>
            matches(f as unknown as Record<string, unknown>, where)
          );
          return row ? pickSelected(row, select) : null;
        },
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          const rows = db.favorites.filter((f) => matches(f, where));
          return rows.map((fav) => {
            const base = pickSelected(fav, select);
            if (select?.product) {
              const prod = db.products.find((p) => p.id === fav.productId)!;
              const prodSelect = (select.product as { select?: Record<string, unknown> }).select;
              const prodOut = pickSelected(prod, prodSelect);
              if (prodSelect?.category) {
                const cat = db.categories.find((c) => c.id === prod.categoryId)!;
                prodOut.category = pickSelected(
                  cat,
                  (prodSelect.category as { select?: Record<string, unknown> }).select
                );
              }
              base.product = prodOut;
            }
            return base;
          });
        },
      },
      variantFavorite: {
        findFirst: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('variantFavorite', 'findFirst');
          const row = db.variantFavorites.find((vf) =>
            matches(vf as unknown as Record<string, unknown>, where)
          );
          return row ? pickSelected(row, select) : null;
        },
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          const rows = db.variantFavorites.filter((vf) => matches(vf, where));
          return rows.map((vf) => {
            const base = pickSelected(vf, select);
            if (select?.variant) {
              const variant = db.variants.find((v) => v.id === vf.variantId)!;
              const varSelect = (select.variant as { select?: Record<string, unknown> }).select;
              const varOut = pickSelected(variant, varSelect);
              if (varSelect?.product) {
                const prod = db.products.find((p) => p.id === variant.productId)!;
                const prodSelect = (varSelect.product as { select?: Record<string, unknown> })
                  .select;
                const prodOut = pickSelected(prod, prodSelect);
                if (prodSelect?.category) {
                  const cat = db.categories.find((c) => c.id === prod.categoryId)!;
                  prodOut.category = pickSelected(
                    cat,
                    (prodSelect.category as { select?: Record<string, unknown> }).select
                  );
                }
                varOut.product = prodOut;
              }
              base.variant = varOut;
            }
            return base;
          });
        },
      },
      productVariant: {
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('productVariant', 'findMany');
          return db.variants
            .filter((v) => matches(v as unknown as Record<string, unknown>, where))
            .map((v) => pickSelected(v, select));
        },
      },
      item: {
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('item', 'findMany');
          return db.items
            .filter((i) => matches(i as unknown as Record<string, unknown>, where))
            .map((i) => pickSelected(i, select));
        },
        findFirst: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('item', 'findFirst');
          const row = db.items.find((i) => matches(i as unknown as Record<string, unknown>, where));
          return row ? pickSelected(row, select) : null;
        },
      },
      listHistoryItem: {
        findMany: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('listHistoryItem', 'findMany');
          return db.historyItems
            .filter((hi) => matches(hi as unknown as Record<string, unknown>, where))
            .map((hi) => pickSelected(hi, select));
        },
        findFirst: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select?: Record<string, unknown>;
        }) => {
          recordOp('listHistoryItem', 'findFirst');
          const row = db.historyItems.find((hi) =>
            matches(hi as unknown as Record<string, unknown>, where)
          );
          return row ? pickSelected(row, select) : null;
        },
      },
      // The addresses of personal pictures; the database tests prove that statement.
      $executeRaw: async () => 0,
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        // Every active administrator row, locked in id order before the deleting account's row.
        if (/FROM\s+users\s+WHERE\s+role\s*=\s*'ADMIN'[\s\S]*FOR\s+UPDATE/i.test(sql)) {
          recordOp('users', 'forUpdateAdmins');
          // The deletion's first `users` lock: hooks that act "before the delete lock" run here.
          await doubles.onBeforeDeleteLock();
          const admins = () =>
            db.users
              .filter((u) => u.role === 'ADMIN' && !u.isGuest)
              .map((u) => u.id)
              .sort();
          for (const id of admins()) {
            await acquireUserLock(id, txId, txReleases);
          }
          return admins().map((id) => ({ id }));
        }
        if (/FROM\s+users\s+WHERE\s+id\s*=\s*\?\s+FOR\s+UPDATE/i.test(sql)) {
          recordOp('users', 'forUpdate');
          const userId = String(values[0]);
          await acquireUserLock(userId, txId, txReleases);
          await doubles.onAfterDeleteLock();
          const user = db.users.find((u) => u.id === userId);
          return user
            ? [
                {
                  id: user.id,
                  email: user.email,
                  password: user.password,
                  role: user.role,
                  isGuest: user.isGuest ?? false,
                },
              ]
            : [];
        }
        if (/FROM\s+users\s+WHERE\s+lower\(email\)\s*=\s*\?[\s\S]+FOR\s+UPDATE/i.test(sql)) {
          const email = String(values[0]);
          const candidates = db.users.filter((u) => u.email.toLowerCase() === email);
          if (candidates.length !== 1) return [];
          const [candidate] = candidates;
          recordOp('users', 'forUpdate');
          await acquireUserLock(candidate.id, txId, txReleases);
          await doubles.onAfterResetLock();
          const user = db.users.find(
            (u) => u.id === candidate.id && u.email.toLowerCase() === email
          );
          return user ? [user] : [];
        }
        // Row locks are not simulated here; the fake only mirrors which rows the SQL selects.
        // Every product the account created, global ones included, with the state the lock read.
        if (/FROM\s+products\s+WHERE\s+"createdById"/i.test(sql)) {
          recordOp('product', 'forUpdate');
          const userId = String(values[0]);
          return db.products
            .filter((p) => p.createdById === userId)
            .map((p) => ({ id: p.id, isGlobal: p.isGlobal }));
        }
        if (/FROM\s+product_variants\s+v\s+WHERE\s+v\."productId"\s*=\s*ANY/i.test(sql)) {
          recordOp('product_variants', 'forUpdate');
          const productIds = new Set(values[0] as string[]);
          return db.variants
            .filter((v) => productIds.has(v.productId))
            .map((v) => ({ id: v.id, productId: v.productId }));
        }
        if (/FROM\s+lists\s+WHERE\s+"userId"/i.test(sql)) {
          recordOp('lists', 'forUpdate');
          const userId = String(values[0]);
          return db.lists.filter((l) => l.userId === userId).map((l) => ({ id: l.id }));
        }
        throw new Error(`Unsupported $queryRaw in test fake: ${sql}`);
      },
      $transaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> => {
        const nextTxId = ++txSeq;
        const snapshot = snapshotDb();
        const releases: Array<() => void> = [];
        try {
          const result = await run(makeClient(nextTxId, releases));
          return result;
        } catch (error) {
          restoreDb(snapshot);
          throw error;
        } finally {
          releases.forEach((release) => release());
        }
      },
    };
    return client;
  }

  return { prisma: makeClient() };
});

const accountRoute = await import('@/app/api/account/route');
const passwordRoute = await import('@/app/api/account/password/route');
const exportRoute = await import('@/app/api/account/export/route');
const resetPasswordRoute = await import('@/app/api/auth/reset-password/route');

function jsonRequest(
  url: string,
  method: string,
  body?: unknown,
  locale: 'ru' | 'en' | 'es' = 'ru'
) {
  return new Request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      cookie: `NEXT_LOCALE=${locale}`,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function seedDatabase() {
  const now = new Date('2026-11-20T10:00:00.000Z');
  const passwordHashA = await bcrypt.hash('Password123', 4);
  const passwordHashB = await bcrypt.hash('OtherPass456', 4);

  db.users = [
    {
      id: 'user-a',
      email: 'alice@example.com',
      name: 'Alice',
      password: passwordHashA,
      image: null,
      role: 'ADMIN',
      emailVerified: now,
      createdProductsCount: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'user-b',
      email: 'bob@example.com',
      name: 'Bob',
      password: passwordHashB,
      image: null,
      role: 'ADMIN',
      emailVerified: now,
      createdProductsCount: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'user-google',
      email: 'google@example.com',
      name: 'Google User',
      password: null,
      image: null,
      role: 'USER',
      emailVerified: now,
      createdProductsCount: 0,
      createdAt: now,
      updatedAt: now,
    },
  ];

  db.emailTokens = [
    {
      id: 'et-a',
      email: 'alice@example.com',
      token: 'secret-verify-a',
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: now,
    },
    {
      id: 'et-b',
      email: 'bob@example.com',
      token: 'secret-verify-b',
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: now,
    },
  ];

  const crypto = await import('node:crypto');
  const hashedResetA = crypto
    .createHash('sha256')
    .update(JSON.stringify(['password-reset', 'user-a', 'raw-reset-token-a']))
    .digest('hex');
  db.resetTokens = [
    {
      id: 'rt-a',
      email: 'alice@example.com',
      token: hashedResetA,
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: now,
    },
    {
      id: 'rt-b',
      email: 'bob@example.com',
      token: 'secret-reset-b',
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: now,
    },
  ];

  db.categories = [{ id: 'cat-1', name: 'Молочные продукты', nameEn: 'Dairy', emoji: '🥛' }];

  db.products = [
    {
      id: 'prod-global-by-a',
      name: 'Молоко',
      nameEn: 'Milk',
      emoji: '🥛',
      isCustom: false,
      imageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      categoryId: 'cat-1',
      isGlobal: true,
      createdById: 'user-a',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod-private-a',
      name: 'Секрет Алисы',
      nameEn: 'Alice Secret',
      emoji: '🧀',
      isCustom: false,
      imageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      categoryId: 'cat-1',
      isGlobal: false,
      createdById: 'user-a',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod-private-b',
      name: 'Секрет Боба',
      nameEn: 'Bob Secret',
      emoji: '🍞',
      isCustom: false,
      imageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      categoryId: 'cat-1',
      isGlobal: false,
      createdById: 'user-b',
      createdAt: now,
      updatedAt: now,
    },
  ];

  db.variants = [
    {
      id: 'var-global',
      name: '3.2%',
      nameEn: 'Whole',
      emoji: '🥛',
      imageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      productId: 'prod-global-by-a',
      createdById: null,
    },
  ];

  db.lists = [
    {
      id: 'list-a',
      name: 'Список Алисы',
      isActive: true,
      userId: 'user-a',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'list-b',
      name: 'Список Боба',
      isActive: true,
      userId: 'user-b',
      createdAt: now,
      updatedAt: now,
    },
  ];

  db.items = [
    {
      id: 'item-a-global',
      listId: 'list-a',
      productId: 'prod-global-by-a',
      variantId: 'var-global',
      isPurchased: false,
      note: '2л',
      createdAt: now,
      updatedAt: now,
      purchasedAt: null,
    },
    {
      id: 'item-a-own',
      listId: 'list-a',
      productId: 'prod-private-a',
      variantId: null,
      isPurchased: false,
      note: null,
      createdAt: now,
      updatedAt: now,
      purchasedAt: null,
    },
    // Legacy item pointing to Bob's private product must never leak into Alice's export.
    {
      id: 'item-a-legacy-foreign',
      listId: 'list-a',
      productId: 'prod-private-b',
      variantId: null,
      isPurchased: false,
      note: null,
      createdAt: now,
      updatedAt: now,
      purchasedAt: null,
    },
    {
      id: 'item-b-global',
      listId: 'list-b',
      productId: 'prod-global-by-a',
      variantId: 'var-global',
      isPurchased: false,
      note: 'для кофе',
      createdAt: now,
      updatedAt: now,
      purchasedAt: null,
    },
    {
      id: 'item-b-own',
      listId: 'list-b',
      productId: 'prod-private-b',
      variantId: null,
      isPurchased: true,
      note: null,
      createdAt: now,
      updatedAt: now,
      purchasedAt: now,
    },
  ];

  db.favorites = [
    {
      id: 'fav-a',
      userId: 'user-a',
      productId: 'prod-private-a',
      usageCount: 3,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'fav-a-legacy',
      userId: 'user-a',
      productId: 'prod-private-b',
      usageCount: 99,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'fav-b',
      userId: 'user-b',
      productId: 'prod-global-by-a',
      usageCount: 2,
      createdAt: now,
      updatedAt: now,
    },
  ];

  db.variantFavorites = [
    {
      id: 'vfav-a',
      userId: 'user-a',
      variantId: 'var-global',
      usageCount: 5,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'vfav-b',
      userId: 'user-b',
      variantId: 'var-global',
      usageCount: 4,
      createdAt: now,
      updatedAt: now,
    },
  ];

  db.histories = [
    {
      id: 'hist-a',
      userId: 'user-a',
      listId: 'list-a',
      listName: 'История Алисы',
      completedAt: now,
      createdAt: now,
    },
    {
      id: 'hist-b',
      userId: 'user-b',
      listId: 'list-b',
      listName: 'История Боба',
      completedAt: now,
      createdAt: now,
    },
  ];

  db.historyItems = [
    {
      id: 'hi-a-own',
      historyId: 'hist-a',
      productId: 'prod-private-a',
      variantId: null,
      productName: 'Секрет Алисы',
      productNameEn: 'Alice Secret',
      productEmoji: '🧀',
      productImageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      categoryName: 'Молочные продукты',
      categoryNameEn: 'Dairy',
      isCustom: false,
      variantName: null,
      variantNameEn: null,
      variantEmoji: null,
      note: null,
      isPurchased: true,
      addedAt: now,
      createdAt: now,
    },
    {
      id: 'hi-a-legacy-foreign',
      historyId: 'hist-a',
      productId: 'prod-private-b',
      variantId: null,
      productName: 'Секрет Боба',
      productNameEn: 'Bob Secret',
      productEmoji: '🍞',
      productImageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      categoryName: 'Молочные продукты',
      categoryNameEn: 'Dairy',
      isCustom: false,
      variantName: null,
      variantNameEn: null,
      variantEmoji: null,
      note: null,
      isPurchased: true,
      addedAt: now,
      createdAt: now,
    },
    {
      id: 'hi-b-global',
      historyId: 'hist-b',
      productId: 'prod-global-by-a',
      variantId: 'var-global',
      productName: 'Молоко',
      productNameEn: 'Milk',
      productEmoji: '🥛',
      productImageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      categoryName: 'Молочные продукты',
      categoryNameEn: 'Dairy',
      isCustom: false,
      variantName: '3.2%',
      variantNameEn: 'Whole',
      variantEmoji: '🥛',
      note: null,
      isPurchased: true,
      addedAt: now,
      createdAt: now,
    },
  ];

  db.aiUsage = [{ userId: 'user-a' }, { userId: 'user-b' }];
  db.funnelEvents = [
    { id: 'fe-a', userId: 'user-a' },
    { id: 'fe-b', userId: 'user-b' },
  ];
}

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  doubles.onBeforePasswordUpdateTx.mockImplementation(() => undefined);
  doubles.onBeforeDeleteLock.mockImplementation(() => undefined);
  doubles.onAfterDeleteLock.mockImplementation(() => undefined);
  doubles.onAfterResetLock.mockImplementation(() => undefined);
  doubles.onBeforeUserDeleteMany.mockImplementation(() => undefined);
  txTrace.length = 0;
  await seedDatabase();
  doubles.requireUser.mockResolvedValue({
    session: { user: { id: 'user-a', email: 'alice@example.com', role: 'ADMIN' } },
  });
});

describe('Account authentication boundary', () => {
  it('returns 401 when unauthenticated across all account endpoints', async () => {
    const unauthorized = Response.json({ error: 'Unauthorized' }, { status: 401 });
    doubles.requireUser.mockResolvedValue(unauthorized);

    expect(
      (await accountRoute.GET(jsonRequest('http://localhost/api/account', 'GET'))).status
    ).toBe(401);
    expect(
      (
        await passwordRoute.POST(
          jsonRequest('http://localhost/api/account/password', 'POST', {
            currentPassword: 'Password123',
            newPassword: 'NewPassword123',
          })
        )
      ).status
    ).toBe(401);
    expect(
      (await exportRoute.GET(jsonRequest('http://localhost/api/account/export', 'GET'))).status
    ).toBe(401);
    expect(
      (
        await accountRoute.DELETE(
          jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' })
        )
      ).status
    ).toBe(401);
  });

  it('never leaks password hash in GET /api/account', async () => {
    const res = await accountRoute.GET(jsonRequest('http://localhost/api/account', 'GET'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.user.hasPassword).toBe(true);
    expect(body.user.password).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(db.users[0].password!);
  });
});

describe('POST /api/account/password', () => {
  it('updates password when current password matches and invalidates pending reset tokens', async () => {
    const res = await passwordRoute.POST(
      jsonRequest(
        'http://localhost/api/account/password',
        'POST',
        { currentPassword: 'Password123', newPassword: 'NewPassword456' },
        'en'
      )
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.message).toBe('Password updated');
    const updatedAlice = db.users.find((u) => u.id === 'user-a')!;
    expect(await bcrypt.compare('NewPassword456', updatedAlice.password!)).toBe(true);
    expect(await bcrypt.compare('Password123', updatedAlice.password!)).toBe(false);
    // Alice's pending reset token must be invalidated; Bob's stays intact.
    expect(db.resetTokens.map((t) => t.email)).toEqual(['bob@example.com']);
  });

  it('rejects wrong current password without modifying hash or reset tokens', async () => {
    const beforeHash = db.users[0].password;
    const res = await passwordRoute.POST(
      jsonRequest(
        'http://localhost/api/account/password',
        'POST',
        { currentPassword: 'WrongPassword1', newPassword: 'NewPassword456' },
        'ru'
      )
    );

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Неверный текущий пароль',
      code: 'INCORRECT_CURRENT_PASSWORD',
    });
    expect(db.users[0].password).toBe(beforeHash);
    expect(db.resetTokens.map((t) => t.email)).toEqual(['alice@example.com', 'bob@example.com']);
  });

  it('rejects passwordless Google users with localized explanation', async () => {
    doubles.requireUser.mockResolvedValue({
      session: { user: { id: 'user-google', email: 'google@example.com', role: 'USER' } },
    });

    const res = await passwordRoute.POST(
      jsonRequest(
        'http://localhost/api/account/password',
        'POST',
        { currentPassword: 'Password123', newPassword: 'NewPassword456' },
        'en'
      )
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.code).toBe('NO_LOCAL_PASSWORD');
    expect(body.error).toContain('Google');
  });

  it('detects concurrent password change (e.g. password reset) with 409 Conflict', async () => {
    const resetHash = await bcrypt.hash('ResetWinner99', 4);
    doubles.onBeforePasswordUpdateTx.mockImplementationOnce(() => {
      db.users[0].password = resetHash;
    });

    const res = await passwordRoute.POST(
      jsonRequest(
        'http://localhost/api/account/password',
        'POST',
        { currentPassword: 'Password123', newPassword: 'NewPassword456' },
        'en'
      )
    );

    expect(res.status).toBe(409);
    expect(db.users[0].password).toBe(resetHash);
  });

  it('allows only one concurrent password-reset request to consume a reset token', async () => {
    const [res1, res2] = await Promise.all([
      resetPasswordRoute.POST(
        jsonRequest(
          'http://localhost/api/auth/reset-password',
          'POST',
          { email: 'alice@example.com', token: 'raw-reset-token-a', password: 'ResetPassword1' },
          'en'
        )
      ),
      resetPasswordRoute.POST(
        jsonRequest(
          'http://localhost/api/auth/reset-password',
          'POST',
          { email: 'alice@example.com', token: 'raw-reset-token-a', password: 'ResetPassword2' },
          'en'
        )
      ),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 400]);
  });
});

describe('GET /api/account/export', () => {
  it('exports only the authenticated user data without foreign rows, password hashes, or tokens', async () => {
    // Even if caller passes a foreign userId query param, server ignores it.
    const res = await exportRoute.GET(
      jsonRequest('http://localhost/api/account/export?userId=user-b', 'GET', undefined, 'en')
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(res.headers.get('content-disposition')).toContain('clickmoji-account-export.json');

    const rawText = await res.text();
    const payload = JSON.parse(rawText);

    expect(payload.profile.id).toBe('user-a');
    expect(payload.profile.email).toBe('alice@example.com');
    expect(payload.profile.password).toBeUndefined();

    // Lists & items: excludes legacy item referencing Bob's private product.
    expect(payload.lists).toHaveLength(1);
    expect(payload.lists[0].id).toBe('list-a');
    expect(payload.lists[0].items.map((i: { product: { id: string } }) => i.product.id)).toEqual([
      'prod-global-by-a',
      'prod-private-a',
    ]);

    // History: excludes legacy snapshot item referencing Bob's private product.
    expect(payload.history).toHaveLength(1);
    expect(payload.history[0].items.map((i: { productId: string }) => i.productId)).toEqual([
      'prod-private-a',
    ]);

    // Favorites: excludes Bob's private product favorite.
    expect(payload.favorites.map((f: { product: { id: string } }) => f.product.id)).toEqual([
      'prod-global-by-a',
      'prod-private-a',
    ]);

    // Created products: Alice's global and private products.
    expect(payload.createdProducts.map((p: { id: string }) => p.id)).toEqual([
      'prod-global-by-a',
      'prod-private-a',
    ]);

    // No secrets, no tokens, no Bob's data anywhere in the serialized JSON.
    for (const forbidden of [
      db.users[0].password!,
      db.users[1].password!,
      'bob@example.com',
      'user-b',
      'prod-private-b',
      'Секрет Боба',
      'Список Боба',
      'История Боба',
      'secret-verify-a',
      'secret-verify-b',
      'secret-reset-b',
      db.resetTokens[0].token,
    ]) {
      expect(rawText).not.toContain(forbidden);
    }
  });

  it('exports the verified variant name without either internal mark', async () => {
    const own = db.historyItems.find((item) => item.id === 'hi-a-own')!;
    own.productId = null;
    own.productWasOwn = true;
    own.variantWasVisible = true;
    own.variantName = 'Крупный';
    own.variantNameEn = 'Large';
    db.historyItems.push({ ...own, id: 'earlier', variantWasVisible: false });

    const response = await exportRoute.GET(
      jsonRequest('http://localhost/api/account/export', 'GET', undefined, 'en')
    );
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.history[0].items).toMatchObject([
      { variantName: 'Крупный', variantNameEn: 'Large' },
      { variantName: null, variantNameEn: null },
    ]);
    expect(JSON.stringify(payload)).not.toMatch(/productWasOwn|variantWasVisible/);
  });

  it('retains detached rows but names only the one marked as mine', async () => {
    const now = new Date('2026-11-20T10:00:00.000Z');
    db.historyItems.push({
      id: 'hi-a-deleted-catalog',
      historyId: 'hist-a',
      productId: null,
      variantId: null,
      productName: 'Удалённый товар',
      productNameEn: 'Deleted Product',
      productEmoji: '🥫',
      productImageUrl: '/unknown.png',
      imageTextLocale: 'ru',
      localizedImages: { en: '/unknown-en.png' },
      categoryName: 'Бакалея',
      categoryNameEn: 'Pantry',
      isCustom: false,
      variantName: 'Большая банка',
      variantNameEn: 'Large jar',
      variantEmoji: '🥫',
      note: '2 шт',
      isPurchased: true,
      addedAt: now,
      createdAt: now,
    });
    // Also delete Alice's own private product (onDelete: SetNull on ListHistoryItem.productId).
    db.historyItems.find((item) => item.id === 'hi-a-own')!.productWasOwn = true;
    cascadeDeleteProducts(['prod-private-a']);

    const res = await exportRoute.GET(
      jsonRequest('http://localhost/api/account/export', 'GET', undefined, 'en')
    );
    expect(res.status).toBe(200);

    const rawText = await res.text();
    const payload = JSON.parse(rawText);

    expect(rawText).not.toContain('productWasOwn');
    expect(payload.history).toHaveLength(1);
    expect(payload.history[0].items).toHaveLength(2);
    expect(payload.history[0].items.map((item: { id: string }) => item.id)).toEqual([
      'hi-a-own',
      'hi-a-deleted-catalog',
    ]);
    expect(payload.history[0].items[0]).toMatchObject({
      id: 'hi-a-own',
      productId: null,
      variantId: null,
      productName: 'Секрет Алисы',
      productNameEn: 'Alice Secret',
    });
    expect(payload.history[0].items[1]).toMatchObject({
      id: 'hi-a-deleted-catalog',
      productId: null,
      variantId: null,
      productName: '—',
      productNameEn: null,
      productEmoji: '',
      productImageUrl: null,
      productImageUrlEn: null,
      localizedImages: null,
      variantName: null,
      variantNameEn: null,
      variantEmoji: null,
      note: '2 шт',
    });

    // Boundary 2: Foreign private product snapshot (hi-a-legacy-foreign) remains excluded.
    expect(rawText).not.toContain('hi-a-legacy-foreign');
    expect(rawText).not.toContain('prod-private-b');
    expect(rawText).not.toContain('Секрет Боба');
    expect(rawText).not.toContain('Bob Secret');
  });
});

describe('GET /api/account/export: picture metadata and the legacy English key', () => {
  async function exportPayload() {
    const res = await exportRoute.GET(
      jsonRequest('http://localhost/api/account/export', 'GET', undefined, 'en')
    );
    expect(res.status).toBe(200);
    return JSON.parse(await res.text());
  }

  it('exports the picture dictionary and projects imageUrlEn from its English entry on products and variants', async () => {
    const product = db.products.find((p) => p.id === 'prod-global-by-a')!;
    product.imageUrl = '/img/milk-ru.png';
    product.imageTextLocale = 'ru';
    product.localizedImages = { en: '/img/milk-en.png', es: '/img/milk-es.png' };
    const variant = db.variants.find((v) => v.id === 'var-global')!;
    variant.imageUrl = '/img/whole.png';
    variant.imageTextLocale = 'none';
    variant.localizedImages = { en: '/img/whole-en.png' };
    const privateAlice = db.products.find((p) => p.id === 'prod-private-a')!;
    privateAlice.imageUrl = '/img/secret.png';
    privateAlice.imageTextLocale = 'en';
    privateAlice.localizedImages = { ru: '/img/secret-ru.png' };
    // A legacy-only value the dictionary does not know about must not reach the download.
    (privateAlice as Record<string, unknown>).imageUrlEn = '/img/legacy-only.png';

    const payload = await exportPayload();

    const expectedProduct = {
      imageUrl: '/img/milk-ru.png',
      imageTextLocale: 'ru',
      localizedImages: { en: '/img/milk-en.png', es: '/img/milk-es.png' },
      imageUrlEn: '/img/milk-en.png',
    };
    const expectedVariant = {
      imageUrl: '/img/whole.png',
      imageTextLocale: 'none',
      localizedImages: { en: '/img/whole-en.png' },
      imageUrlEn: '/img/whole-en.png',
    };

    const listItem = payload.lists[0].items.find((i: { id: string }) => i.id === 'item-a-global');
    expect(listItem.product).toMatchObject(expectedProduct);
    expect(listItem.variant).toMatchObject(expectedVariant);

    const productFavorite = payload.favorites.find(
      (f: { variant: unknown; product: { id: string } }) =>
        f.variant === null && f.product.id === 'prod-private-a'
    );
    expect(productFavorite.product).toMatchObject({
      imageUrl: '/img/secret.png',
      imageTextLocale: 'en',
      localizedImages: { ru: '/img/secret-ru.png' },
      imageUrlEn: null,
    });

    const variantFavorite = payload.favorites.find(
      (f: { variant: { id: string } | null }) => f.variant?.id === 'var-global'
    );
    expect(variantFavorite.product).toMatchObject(expectedProduct);
    expect(variantFavorite.variant).toMatchObject(expectedVariant);

    const created = payload.createdProducts.find(
      (p: { id: string }) => p.id === 'prod-global-by-a'
    );
    expect(created).toMatchObject(expectedProduct);
    expect(created.variants).toHaveLength(1);
    expect(created.variants[0]).toMatchObject(expectedVariant);

    // The legacy column is not read: a dictionary without an English entry gives a null legacy key.
    const privateProduct = payload.createdProducts.find(
      (p: { id: string }) => p.id === 'prod-private-a'
    );
    expect(privateProduct).toMatchObject({
      imageUrl: '/img/secret.png',
      imageTextLocale: 'en',
      localizedImages: { ru: '/img/secret-ru.png' },
      imageUrlEn: null,
    });
    expect(JSON.stringify(payload)).not.toContain('legacy-only');
  });

  it('exports the history picture snapshot and projects productImageUrlEn from its dictionary', async () => {
    const own = db.historyItems.find((h) => h.id === 'hi-a-own')!;
    own.productImageUrl = '/img/secret-ru.png';
    own.imageTextLocale = 'ru';
    own.localizedImages = { en: '/img/secret-en.png' };
    (own as Record<string, unknown>).productImageUrlEn = '/img/legacy-only.png';

    const payload = await exportPayload();

    expect(payload.history[0].items).toHaveLength(1);
    expect(payload.history[0].items[0]).toMatchObject({
      id: 'hi-a-own',
      productImageUrl: '/img/secret-ru.png',
      imageTextLocale: 'ru',
      localizedImages: { en: '/img/secret-en.png' },
      productImageUrlEn: '/img/secret-en.png',
    });
    expect(JSON.stringify(payload)).not.toContain('legacy-only');
  });

  it('keeps picture fields on a snapshot whose variant is cleared, and exports no picture of a hidden product', async () => {
    const foreign = db.historyItems.find((h) => h.id === 'hi-a-legacy-foreign')!;
    foreign.productImageUrl = '/img/bob-secret.png';
    foreign.localizedImages = { en: '/img/bob-secret-en.png' };
    const own = db.historyItems.find((h) => h.id === 'hi-a-own')!;
    own.productId = null;
    own.productWasOwn = true;
    own.variantId = 'var-global';
    own.variantName = '3.2%';
    own.localizedImages = { en: '/img/own-en.png' };

    const payload = await exportPayload();
    const rawText = JSON.stringify(payload);

    expect(rawText).not.toContain('bob-secret');
    const [item] = payload.history[0].items;
    expect(item.id).toBe('hi-a-own');
    expect(item.productImageUrlEn).toBe('/img/own-en.png');
    expect(item.localizedImages).toEqual({ en: '/img/own-en.png' });
  });
});

describe('GET /api/account/export: variant must belong to the item product and stay visible', () => {
  const now = new Date('2026-11-20T10:00:00.000Z');

  function addVariantFixtures() {
    db.variants.push(
      {
        id: 'var-private-b',
        name: 'Секретный вариант Боба',
        nameEn: 'Bob secret variant',
        emoji: '🍞',
        imageUrl: null,
        imageTextLocale: null,
        localizedImages: null,
        productId: 'prod-private-b',
        createdById: null,
      },
      {
        id: 'var-private-a',
        name: 'Секретный вариант Алисы',
        nameEn: 'Alice secret variant',
        emoji: '🧀',
        imageUrl: null,
        imageTextLocale: null,
        localizedImages: null,
        productId: 'prod-private-a',
        createdById: null,
      }
    );
  }

  it('keeps an owned live item but drops a variant of another private product or of another product', async () => {
    addVariantFixtures();
    db.items.push(
      {
        id: 'item-a-foreign-variant',
        listId: 'list-a',
        productId: 'prod-global-by-a',
        variantId: 'var-private-b',
        isPurchased: false,
        note: null,
        createdAt: now,
        updatedAt: now,
        purchasedAt: null,
      },
      {
        id: 'item-a-inconsistent-variant',
        listId: 'list-a',
        productId: 'prod-global-by-a',
        variantId: 'var-private-a',
        isPurchased: false,
        note: null,
        createdAt: now,
        updatedAt: now,
        purchasedAt: null,
      }
    );

    const res = await exportRoute.GET(
      jsonRequest('http://localhost/api/account/export', 'GET', undefined, 'en')
    );
    expect(res.status).toBe(200);
    const rawText = await res.text();
    const items = JSON.parse(rawText).lists[0].items as Array<{
      id: string;
      product: { id: string };
      variant: { id: string; name: string } | null;
    }>;
    const byId = new Map(items.map((item) => [item.id, item]));

    expect([...byId.keys()].sort()).toEqual([
      'item-a-foreign-variant',
      'item-a-global',
      'item-a-inconsistent-variant',
      'item-a-own',
    ]);
    expect(byId.get('item-a-foreign-variant')).toMatchObject({
      product: { id: 'prod-global-by-a' },
      variant: null,
    });
    expect(byId.get('item-a-inconsistent-variant')).toMatchObject({
      product: { id: 'prod-global-by-a' },
      variant: null,
    });
    // Positive: a variant of the same visible product is still exported.
    expect(byId.get('item-a-global')?.variant).toMatchObject({ id: 'var-global', name: '3.2%' });
    expect(byId.get('item-a-own')?.variant).toBeNull();
    expect(rawText).not.toContain('var-private-b');
    expect(rawText).not.toContain('Секретный вариант Боба');
    expect(rawText).not.toContain('Bob secret variant');
  });

  it('keeps snapshot rows but clears foreign or inconsistent snapshot variant fields, and keeps consistent ones', async () => {
    addVariantFixtures();
    const snapshot = (id: string, overrides: Partial<(typeof db.historyItems)[number]>) => ({
      id,
      historyId: 'hist-a',
      productId: null as string | null,
      variantId: null as string | null,
      productName: 'Молоко',
      productNameEn: 'Milk',
      productEmoji: '🥛',
      productImageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      categoryName: 'Молочные продукты',
      categoryNameEn: 'Dairy',
      isCustom: false,
      variantName: null as string | null,
      variantNameEn: null as string | null,
      variantEmoji: null as string | null,
      note: null,
      isPurchased: true,
      addedAt: now,
      createdAt: now,
      ...overrides,
    });
    db.historyItems.push(
      snapshot('hi-a-global-variant', {
        productId: 'prod-global-by-a',
        variantId: 'var-global',
        variantName: '3.2%',
        variantNameEn: 'Whole',
        variantEmoji: '🥛',
      }),
      snapshot('hi-a-foreign-variant', {
        productId: 'prod-global-by-a',
        variantWasVisible: true,
        variantId: 'var-private-b',
        variantName: 'Секретный вариант Боба',
        variantNameEn: 'Bob secret variant',
        variantEmoji: '🍞',
      }),
      snapshot('hi-a-inconsistent-variant', {
        productId: 'prod-global-by-a',
        variantWasVisible: true,
        variantId: 'var-private-a',
        variantName: 'Секретный вариант Алисы',
        variantNameEn: 'Alice secret variant',
        variantEmoji: '🧀',
      }),
      snapshot('hi-a-null-product-foreign-variant', {
        productId: null,
        variantId: 'var-private-b',
        variantName: 'Секретный вариант Боба',
        variantNameEn: 'Bob secret variant',
        variantEmoji: '🍞',
      }),
      snapshot('hi-a-null-product-own-variant', {
        productId: null,
        variantId: 'var-private-a',
        variantName: 'Секретный вариант Алисы',
        variantNameEn: 'Alice secret variant',
        variantEmoji: '🧀',
      })
    );

    const res = await exportRoute.GET(
      jsonRequest('http://localhost/api/account/export', 'GET', undefined, 'en')
    );
    expect(res.status).toBe(200);
    const rawText = await res.text();
    const items = JSON.parse(rawText).history[0].items as Array<Record<string, string | null>>;
    const byId = new Map(items.map((item) => [item.id, item]));

    // Legacy snapshot of Bob's private product stays excluded (existing rule).
    expect([...byId.keys()].sort()).toEqual([
      'hi-a-foreign-variant',
      'hi-a-global-variant',
      'hi-a-inconsistent-variant',
      'hi-a-null-product-foreign-variant',
      'hi-a-null-product-own-variant',
      'hi-a-own',
    ]);
    const cleared = {
      variantId: null,
      variantName: null,
      variantNameEn: null,
      variantEmoji: null,
    };
    expect(byId.get('hi-a-foreign-variant')).toMatchObject({
      productId: 'prod-global-by-a',
      productName: 'Молоко',
      ...cleared,
    });
    expect(byId.get('hi-a-inconsistent-variant')).toMatchObject(cleared);
    expect(byId.get('hi-a-null-product-foreign-variant')).toMatchObject({
      productId: null,
      ...cleared,
    });
    // Positive: consistent visible variant keeps its snapshot fields.
    expect(byId.get('hi-a-global-variant')).toMatchObject({
      variantId: 'var-global',
      variantName: '3.2%',
      variantNameEn: 'Whole',
    });
    // Positive: productId=null with a variant owned by a visible product keeps the variant.
    expect(byId.get('hi-a-null-product-own-variant')).toMatchObject({
      productId: null,
      variantId: 'var-private-a',
      variantName: 'Секретный вариант Алисы',
    });
    expect(rawText).not.toContain('var-private-b');
    expect(rawText).not.toContain('Секретный вариант Боба');
    expect(rawText).not.toContain('Bob secret variant');
  });
});

describe('DELETE /api/account', () => {
  it('rejects wrong password without deleting any records', async () => {
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'WrongPassword1' }, 'en')
    );

    expect(res.status).toBe(400);
    expect(db.users.map((u) => u.id)).toContain('user-a');
    expect(db.lists.map((l) => l.id)).toContain('list-a');
  });

  it('deletes user data, tokens, and private products transactionally while preserving other users and SetNull global products', async () => {
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'ru')
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, message: 'Аккаунт удалён' });

    // Alice and all her owned data/tokens/private products are gone.
    expect(db.users.map((u) => u.id)).toEqual(['user-b', 'user-google']);
    expect(db.emailTokens.map((t) => t.email)).toEqual(['bob@example.com']);
    expect(db.resetTokens.map((t) => t.email)).toEqual(['bob@example.com']);
    expect(db.lists.map((l) => l.userId)).toEqual(['user-b']);
    expect(db.histories.map((h) => h.userId)).toEqual(['user-b']);
    expect(db.favorites.map((f) => f.userId)).toEqual(['user-b']);
    expect(db.variantFavorites.map((vf) => vf.userId)).toEqual(['user-b']);
    expect(db.aiUsage.map((a) => a.userId)).toEqual(['user-b']);
    expect(db.funnelEvents.map((e) => e.userId)).toEqual(['user-b']);

    // Alice's private product is deleted, while global product created by Alice stays with createdById=null (SetNull).
    expect(db.products.map((p) => p.id)).toEqual(['prod-global-by-a', 'prod-private-b']);
    const globalProd = db.products.find((p) => p.id === 'prod-global-by-a')!;
    expect(globalProd.isGlobal).toBe(true);
    expect(globalProd.createdById).toBeNull();

    // Bob's items, favorites, variant favorites, and history referencing that global product remain intact!
    expect(db.items.map((i) => i.id)).toEqual(['item-b-global', 'item-b-own']);
    expect(db.favorites.map((f) => f.id)).toEqual(['fav-b']);
    expect(db.variantFavorites.map((vf) => vf.id)).toEqual(['vfav-b']);
    expect(db.historyItems.map((hi) => hi.id)).toEqual(['hi-b-global']);
  });

  it('requires confirmation phrase for passwordless Google users and deletes on match', async () => {
    doubles.requireUser.mockResolvedValue({
      session: { user: { id: 'user-google', email: 'google@example.com', role: 'USER' } },
    });

    const bad = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { confirmation: 'nope' }, 'en')
    );
    expect(bad.status).toBe(400);
    expect(db.users.map((u) => u.id)).toContain('user-google');

    const ok = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { confirmation: 'DELETE' }, 'en')
    );
    expect(ok.status).toBe(200);
    expect(db.users.map((u) => u.id)).not.toContain('user-google');
  });

  it('returns 409 and leaves user and data intact when password changes before delete transaction locks row', async () => {
    const newHash = await bcrypt.hash('ConcurrentReset1', 4);
    doubles.onBeforeDeleteLock.mockImplementationOnce(() => {
      db.users[0].password = newHash;
    });

    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
    );

    expect(res.status).toBe(409);
    expect(db.users.find((u) => u.id === 'user-a')?.password).toBe(newHash);
    expect(db.emailTokens.map((t) => t.email)).toEqual(['alice@example.com', 'bob@example.com']);
    expect(db.resetTokens.map((t) => t.email)).toEqual(['alice@example.com', 'bob@example.com']);
    expect(db.products.map((p) => p.id)).toContain('prod-private-a');
    expect(db.lists.map((l) => l.id)).toContain('list-a');
  });

  it('rolls back deleted tokens and private products when user.deleteMany CAS sees concurrent password change', async () => {
    const originalHash = db.users[0].password;
    const newHash = await bcrypt.hash('MidTxChange1', 4);
    doubles.onBeforeUserDeleteMany.mockImplementationOnce(() => {
      db.users[0].password = newHash;
    });

    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
    );

    expect(res.status).toBe(409);
    // All deletions performed earlier inside the transaction must be rolled back.
    expect(db.users.find((u) => u.id === 'user-a')?.password).toBe(originalHash);
    expect(db.emailTokens.map((t) => t.id)).toEqual(['et-a', 'et-b']);
    expect(db.resetTokens.map((t) => t.id)).toEqual(['rt-a', 'rt-b']);
    expect(db.products.map((p) => p.id)).toEqual([
      'prod-global-by-a',
      'prod-private-a',
      'prod-private-b',
    ]);
    expect(db.lists.map((l) => l.id)).toEqual(['list-a', 'list-b']);
    expect(db.histories.map((h) => h.id)).toEqual(['hist-a', 'hist-b']);
  });

  it('returns 409 for passwordless Google user if a password is set concurrently before deletion', async () => {
    doubles.requireUser.mockResolvedValue({
      session: { user: { id: 'user-google', email: 'google@example.com', role: 'USER' } },
    });
    const setHash = await bcrypt.hash('NewResetPass1', 4);
    doubles.onBeforeDeleteLock.mockImplementationOnce(() => {
      db.users.find((u) => u.id === 'user-google')!.password = setHash;
    });

    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { confirmation: 'DELETE' }, 'en')
    );

    expect(res.status).toBe(409);
    expect(db.users.find((u) => u.id === 'user-google')?.password).toBe(setHash);
  });

  it('serializes concurrent deleteAccount and reset-password when delete locks user first without deadlock or 500', async () => {
    let resetPromise: Promise<Response> | undefined;
    doubles.onAfterDeleteLock.mockImplementationOnce(() => {
      resetPromise = resetPasswordRoute.POST(
        jsonRequest(
          'http://localhost/api/auth/reset-password',
          'POST',
          { email: 'alice@example.com', token: 'raw-reset-token-a', password: 'ResetWinner1' },
          'en'
        )
      );
    });

    const deleteRes = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
    );
    const resetRes = await resetPromise!;

    expect(deleteRes.status).toBe(200);
    expect(resetRes.status).toBe(400);
    expect(db.users.find((u) => u.id === 'user-a')).toBeUndefined();
    expect(db.resetTokens.map((t) => t.email)).toEqual(['bob@example.com']);
  });

  it('serializes concurrent reset-password and deleteAccount when reset locks user first and rejects delete with 409', async () => {
    let deletePromise: Promise<Response> | undefined;
    let releaseReset!: () => void;
    const resetCanContinue = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });

    doubles.onBeforeDeleteLock.mockImplementationOnce(() => {
      releaseReset();
    });
    doubles.onAfterResetLock.mockImplementationOnce(async () => {
      // Launch deleteAccount while reset-password holds the user lock and before it updates the
      // password hash, then wait until deleteAccount has passed bcrypt.compare and reached its lock.
      deletePromise = accountRoute.DELETE(
        jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
      );
      await resetCanContinue;
    });

    const resetRes = await resetPasswordRoute.POST(
      jsonRequest(
        'http://localhost/api/auth/reset-password',
        'POST',
        { email: 'alice@example.com', token: 'raw-reset-token-a', password: 'ResetWinner1' },
        'en'
      )
    );
    const deleteRes = await deletePromise!;

    expect(resetRes.status).toBe(200);
    expect(deleteRes.status).toBe(409);
    const alice = db.users.find((u) => u.id === 'user-a')!;
    expect(alice).toBeDefined();
    expect(await bcrypt.compare('ResetWinner1', alice.password!)).toBe(true);
    expect(db.products.map((p) => p.id)).toContain('prod-private-a');
    expect(db.lists.map((l) => l.id)).toContain('list-a');
  });

  it('acquires users lock before passwordResetToken across password change, reset-password, and deleteAccount', async () => {
    await passwordRoute.POST(
      jsonRequest(
        'http://localhost/api/account/password',
        'POST',
        { currentPassword: 'Password123', newPassword: 'NewPassword456' },
        'en'
      )
    );
    await seedDatabase();
    await resetPasswordRoute.POST(
      jsonRequest(
        'http://localhost/api/auth/reset-password',
        'POST',
        { email: 'alice@example.com', token: 'raw-reset-token-a', password: 'ResetPassword1' },
        'en'
      )
    );
    await seedDatabase();
    await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
    );

    const tablesByTx = new Map<number, string[]>();
    for (const entry of txTrace) {
      const list = tablesByTx.get(entry.tx) ?? [];
      list.push(entry.table);
      tablesByTx.set(entry.tx, list);
    }

    expect(tablesByTx.size).toBe(3);
    for (const tables of tablesByTx.values()) {
      expect(tables[0]).toBe('users');
      const tokenIdx = tables.indexOf('passwordResetToken');
      expect(tokenIdx).toBeGreaterThan(0);
    }
  });
});

describe('DELETE /api/account: another user referencing a private product keeps that product', () => {
  const now = new Date('2026-11-20T10:00:00.000Z');

  // Adds one cross-owner reference of Bob to Alice's private data through a real FK path, then
  // deletes Alice. The deletion must succeed; each test checks the rows that the reference keeps.
  async function deleteWithForeignReference(addReference: () => void) {
    db.variants.push({
      id: 'var-private-a',
      name: 'Секретный вариант Алисы',
      nameEn: 'Alice secret variant',
      emoji: '🧀',
      imageUrl: null,
      imageTextLocale: null,
      localizedImages: null,
      productId: 'prod-private-a',
      createdById: null,
    });
    addReference();

    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, message: 'Account deleted' });
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(db.users.map((u) => u.id)).not.toContain('user-a');
    expect(db.users.map((u) => u.id)).toContain('user-b');
  }

  it('keeps another list item on a private product with its note (Item.productId)', async () => {
    await deleteWithForeignReference(() => {
      db.items.push({
        id: 'item-b-foreign',
        listId: 'list-b',
        productId: 'prod-private-a',
        variantId: null,
        isPurchased: false,
        note: 'Бобу нужно',
        createdAt: now,
        updatedAt: now,
        purchasedAt: null,
      });
    });

    expect(db.items.find((i) => i.id === 'item-b-foreign')).toMatchObject({
      listId: 'list-b',
      productId: 'prod-private-a',
      note: 'Бобу нужно',
    });
    expect(db.products.find((p) => p.id === 'prod-private-a')).toMatchObject({
      isGlobal: false,
      createdById: null,
    });
  });

  it('keeps another list item that uses a private variant on a global product, and that variant (Item.variantId)', async () => {
    await deleteWithForeignReference(() => {
      db.items.push({
        id: 'item-b-foreign-variant',
        listId: 'list-b',
        productId: 'prod-global-by-a',
        variantId: 'var-private-a',
        isPurchased: false,
        note: null,
        createdAt: now,
        updatedAt: now,
        purchasedAt: null,
      });
    });

    expect(db.items.find((i) => i.id === 'item-b-foreign-variant')?.variantId).toBe(
      'var-private-a'
    );
    expect(db.variants.find((v) => v.id === 'var-private-a')).toMatchObject({
      productId: 'prod-private-a',
    });
    expect(db.products.find((p) => p.id === 'prod-private-a')).toMatchObject({
      isGlobal: false,
      createdById: null,
    });
  });

  it('keeps another user favorite of a private product (Favorite.productId)', async () => {
    await deleteWithForeignReference(() => {
      db.favorites.push({
        id: 'fav-b-foreign',
        userId: 'user-b',
        productId: 'prod-private-a',
        usageCount: 1,
        createdAt: now,
        updatedAt: now,
      });
    });

    expect(db.favorites.map((f) => [f.id, f.userId, f.productId])).toContainEqual([
      'fav-b-foreign',
      'user-b',
      'prod-private-a',
    ]);
    expect(db.products.find((p) => p.id === 'prod-private-a')?.createdById).toBeNull();
  });

  it('keeps another user starred private variant (VariantFavorite.variantId)', async () => {
    await deleteWithForeignReference(() => {
      db.variantFavorites.push({
        id: 'vfav-b-foreign',
        userId: 'user-b',
        variantId: 'var-private-a',
        usageCount: 1,
        createdAt: now,
        updatedAt: now,
      });
    });

    expect(db.variantFavorites.map((vf) => [vf.id, vf.variantId])).toContainEqual([
      'vfav-b-foreign',
      'var-private-a',
    ]);
    expect(db.variants.find((v) => v.id === 'var-private-a')).toBeDefined();
  });

  it('keeps another history snapshot that points at a private product (ListHistoryItem.productId)', async () => {
    await deleteWithForeignReference(() => {
      db.historyItems.push({
        id: 'hi-b-foreign',
        historyId: 'hist-b',
        productId: 'prod-private-a',
        variantId: null,
        productName: 'Секрет Алисы',
        productNameEn: 'Alice Secret',
        productEmoji: '🧀',
        productImageUrl: null,
        imageTextLocale: null,
        localizedImages: null,
        categoryName: 'Молочные продукты',
        categoryNameEn: 'Dairy',
        isCustom: false,
        variantName: null,
        variantNameEn: null,
        variantEmoji: null,
        note: null,
        isPurchased: true,
        addedAt: now,
        createdAt: now,
      });
    });

    expect(db.historyItems.find((hi) => hi.id === 'hi-b-foreign')?.productId).toBe(
      'prod-private-a'
    );
    expect(db.products.find((p) => p.id === 'prod-private-a')?.createdById).toBeNull();
  });

  it('keeps another history snapshot that keeps a private variant (ListHistoryItem.variantId)', async () => {
    await deleteWithForeignReference(() => {
      db.historyItems.push({
        id: 'hi-b-foreign-variant',
        historyId: 'hist-b',
        productId: 'prod-global-by-a',
        variantId: 'var-private-a',
        productName: 'Молоко',
        productNameEn: 'Milk',
        productEmoji: '🥛',
        productImageUrl: null,
        imageTextLocale: null,
        localizedImages: null,
        categoryName: 'Молочные продукты',
        categoryNameEn: 'Dairy',
        isCustom: false,
        variantName: 'Секретный вариант Алисы',
        variantNameEn: 'Alice secret variant',
        variantEmoji: '🧀',
        note: null,
        isPurchased: true,
        addedAt: now,
        createdAt: now,
      });
    });

    expect(db.historyItems.find((hi) => hi.id === 'hi-b-foreign-variant')?.variantId).toBe(
      'var-private-a'
    );
    expect(db.products.find((p) => p.id === 'prod-private-a')).toMatchObject({
      isGlobal: false,
      createdById: null,
    });
  });

  it('keeps another user history that pointed at a list of the deleted account, with listId cleared (ListHistory.listId SetNull)', async () => {
    await deleteWithForeignReference(() => {
      db.histories.push({
        id: 'hist-b-foreign',
        userId: 'user-b',
        listId: 'list-a',
        listName: 'Чужая история',
        completedAt: now,
        createdAt: now,
      });
    });

    expect(db.histories.find((h) => h.id === 'hist-b-foreign')).toMatchObject({
      userId: 'user-b',
      listId: null,
      listName: 'Чужая история',
    });
    expect(db.lists.map((l) => l.userId)).not.toContain('user-a');
  });

  it('deletes the private products nobody else references and keeps only the referenced one', async () => {
    await deleteWithForeignReference(() => {
      db.items.push({
        id: 'item-b-foreign',
        listId: 'list-b',
        productId: 'prod-private-a',
        variantId: null,
        isPurchased: false,
        note: null,
        createdAt: now,
        updatedAt: now,
        purchasedAt: null,
      });
      db.products.push({
        id: 'prod-private-free',
        name: 'Свободный товар',
        nameEn: 'Free product',
        emoji: '🍪',
        isCustom: true,
        imageUrl: null,
        imageTextLocale: null,
        localizedImages: null,
        categoryId: 'cat-1',
        isGlobal: false,
        createdById: 'user-a',
        createdAt: now,
        updatedAt: now,
      });
      db.variants.push({
        id: 'var-private-free',
        name: 'Свободный вариант',
        nameEn: 'Free variant',
        emoji: '🍪',
        imageUrl: null,
        imageTextLocale: null,
        localizedImages: null,
        productId: 'prod-private-free',
        createdById: null,
      });
    });

    expect(db.products.map((p) => [p.id, p.isGlobal, p.createdById]).sort()).toEqual(
      [
        ['prod-global-by-a', true, null],
        ['prod-private-a', false, null],
        ['prod-private-b', false, 'user-b'],
      ].sort()
    );
    expect(db.variants.map((v) => v.id)).not.toContain('var-private-free');
    expect(db.items.find((i) => i.id === 'item-b-foreign')?.productId).toBe('prod-private-a');
  });
});

describe('guest account boundary: the DB label decides', () => {
  const GUEST_EMAIL = 'guest_0f1e2d3c@guest.clickmoji.invalid';

  beforeEach(() => {
    const now = new Date();
    db.users.push({
      id: 'user-guest',
      email: GUEST_EMAIL,
      name: null,
      password: null,
      image: null,
      role: 'USER',
      emailVerified: null,
      createdProductsCount: 0,
      createdAt: now,
      updatedAt: now,
      isGuest: true,
    });
    doubles.requireUser.mockResolvedValue({
      session: { user: { id: 'user-guest', email: GUEST_EMAIL, role: 'USER', isGuest: true } },
    });
  });

  it('refuses DELETE for a guest even with the confirmation phrase, and keeps the row', async () => {
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { confirmation: 'DELETE' }, 'en')
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: 'A guest account cannot be deleted from this page',
      code: 'GUEST_ACCOUNT',
    });
    expect(db.users.map((u) => u.id)).toContain('user-guest');
  });

  it('reports the guest label and no local password on GET /api/account', async () => {
    const res = await accountRoute.GET(jsonRequest('http://localhost/api/account', 'GET'));

    expect((await res.json()).user).toMatchObject({
      id: 'user-guest',
      isGuest: true,
      hasPassword: false,
    });
  });

  it('refuses a password change for a guest, which has no local password', async () => {
    const res = await passwordRoute.POST(
      jsonRequest(
        'http://localhost/api/account/password',
        'POST',
        { currentPassword: 'Password123', newPassword: 'NewPassword123' },
        'en'
      )
    );

    expect(res.status).toBe(400);
  });
});

describe('DELETE /api/account: the last active administrator (AGE-1977)', () => {
  // Every row a refused deletion must leave as it was.
  function snapshotState() {
    return JSON.stringify({
      users: db.users,
      emailTokens: db.emailTokens,
      resetTokens: db.resetTokens,
      products: db.products,
      variants: db.variants,
      lists: db.lists,
      items: db.items,
      favorites: db.favorites,
      histories: db.histories,
      historyItems: db.historyItems,
    });
  }

  function makeOnlyAdmin() {
    db.users.find((u) => u.id === 'user-b')!.role = 'USER';
  }

  it.each([
    ['ru', 'Нельзя удалить единственного администратора'],
    ['en', 'You can’t delete the only administrator'],
  ] as const)(
    'refuses the only admin with a coded %s message and keeps every row',
    async (locale, text) => {
      makeOnlyAdmin();
      const before = snapshotState();

      const res = await accountRoute.DELETE(
        jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, locale)
      );

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: text, code: 'LAST_ADMIN' });
      expect(snapshotState()).toBe(before);
    }
  );

  it('still checks the password first: a wrong password from the only admin is a password error', async () => {
    makeOnlyAdmin();
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'WrongPassword1' }, 'en')
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INCORRECT_PASSWORD');
  });

  it('does not count a guest row with the ADMIN role as a second administrator', async () => {
    makeOnlyAdmin();
    const now = new Date();
    db.users.push({
      id: 'user-guest-admin',
      email: 'guest_admin@guest.clickmoji.invalid',
      name: null,
      password: null,
      image: null,
      role: 'ADMIN',
      emailVerified: null,
      createdProductsCount: 0,
      createdAt: now,
      updatedAt: now,
      isGuest: true,
    });
    const before = snapshotState();

    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
    );

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('LAST_ADMIN');
    expect(snapshotState()).toBe(before);
  });

  it('requires an ownership transfer even with a second administrator', async () => {
    vi.stubEnv('ADMIN_OWNER_ID', ' user-a ');
    try {
      const before = snapshotState();
      const response = await accountRoute.DELETE(
        jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'OWNER_TRANSFER_REQUIRED' });
      expect(snapshotState()).toBe(before);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('deletes one of two administrators and keeps the other one an administrator', async () => {
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { password: 'Password123' }, 'en')
    );

    expect(res.status).toBe(200);
    expect(db.users.map((u) => u.id)).not.toContain('user-a');
    expect(db.users.find((u) => u.id === 'user-b')?.role).toBe('ADMIN');
  });

  it('lets an ordinary user delete the account while a single administrator exists', async () => {
    makeOnlyAdmin();
    doubles.requireUser.mockResolvedValue({
      session: { user: { id: 'user-google', email: 'google@example.com', role: 'USER' } },
    });
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { confirmation: 'delete' }, 'en')
    );
    expect(res.status).toBe(200);
    expect(db.users.map((u) => u.id)).toEqual(['user-a', 'user-b']);
  });

  it('reports isOnlyAdmin on GET /api/account for the only admin and not for one of two', async () => {
    const twoAdmins = await (
      await accountRoute.GET(jsonRequest('http://localhost/api/account', 'GET'))
    ).json();
    expect(twoAdmins.user.isOnlyAdmin).toBe(false);

    makeOnlyAdmin();
    const onlyAdmin = await (
      await accountRoute.GET(jsonRequest('http://localhost/api/account', 'GET'))
    ).json();
    expect(onlyAdmin.user.isOnlyAdmin).toBe(true);

    doubles.requireUser.mockResolvedValue({
      session: { user: { id: 'user-b', email: 'bob@example.com', role: 'USER' } },
    });
    const ordinary = await (
      await accountRoute.GET(jsonRequest('http://localhost/api/account', 'GET'))
    ).json();
    expect(ordinary.user.isOnlyAdmin).toBe(false);
  });

  it.each([
    ['linked', 'google-subject-a', true],
    ['not linked', null, false],
  ] as const)(
    'reports both isOnlyAdmin and hasGoogle with Google %s, without the raw credentials (AGE-1895)',
    async (_label, googleSubject, hasGoogle) => {
      db.users.find((u) => u.id === 'user-a')!.googleSubject = googleSubject;
      makeOnlyAdmin();

      const res = await accountRoute.GET(jsonRequest('http://localhost/api/account', 'GET'));
      const { user } = await res.json();

      expect(user).toMatchObject({ isOnlyAdmin: true, hasGoogle, hasPassword: true });
      expect(user).not.toHaveProperty('password');
      expect(user).not.toHaveProperty('googleSubject');
    }
  );
});

describe('account API error codes and the confirmation word (AGE-1977)', () => {
  it.each([
    [{ password: 'WrongPassword1' }, 'user-a', 400, 'INCORRECT_PASSWORD'],
    [{}, 'user-a', 400, 'PASSWORD_REQUIRED'],
    [{ confirmation: 'remove' }, 'user-google', 400, 'CONFIRMATION_REQUIRED'],
  ] as const)('DELETE %j as %s returns %i with code %s', async (body, userId, status, code) => {
    doubles.requireUser.mockResolvedValue({
      session: { user: { id: userId, email: `${userId}@example.com`, role: 'USER' } },
    });
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', body, 'en')
    );
    expect(res.status).toBe(status);
    expect((await res.json()).code).toBe(code);
  });

  it('returns INVALID_REQUEST for a malformed DELETE body', async () => {
    const res = await accountRoute.DELETE(
      new Request('http://localhost/api/account', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: '{',
      })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('INVALID_REQUEST');
  });

  it.each([
    ['ru', 'Введите слово «удалить» для подтверждения удаления'],
    ['en', 'Type "delete" to confirm account deletion'],
    ['es', 'Escribe «eliminar» para confirmar la eliminación de la cuenta'],
  ] as const)('asks for the confirmation word in lowercase in %s', async (locale, text) => {
    doubles.requireUser.mockResolvedValue({
      session: { user: { id: 'user-google', email: 'google@example.com', role: 'USER' } },
    });
    const res = await accountRoute.DELETE(
      jsonRequest('http://localhost/api/account', 'DELETE', { confirmation: 'nope' }, locale)
    );
    expect((await res.json()).error).toBe(text);
  });

  it.each(['удалить', 'Удалить', 'УдАлИтЬ', 'delete', 'DeLeTe', '  DELETE  ', 'Eliminar'])(
    'accepts the confirmation word %j in any case',
    async (confirmation) => {
      doubles.requireUser.mockResolvedValue({
        session: { user: { id: 'user-google', email: 'google@example.com', role: 'USER' } },
      });
      const res = await accountRoute.DELETE(
        jsonRequest('http://localhost/api/account', 'DELETE', { confirmation }, 'ru')
      );
      expect(res.status).toBe(200);
      expect(db.users.map((u) => u.id)).not.toContain('user-google');
    }
  );

  it.each(['remove', 'удалит', 'deletee', ''])(
    'refuses the wrong word %j',
    async (confirmation) => {
      doubles.requireUser.mockResolvedValue({
        session: { user: { id: 'user-google', email: 'google@example.com', role: 'USER' } },
      });
      const res = await accountRoute.DELETE(
        jsonRequest('http://localhost/api/account', 'DELETE', { confirmation }, 'ru')
      );
      expect(res.status).toBe(400);
      expect(db.users.map((u) => u.id)).toContain('user-google');
    }
  );

  it.each([
    [{ currentPassword: 'Password123', newPassword: 'short' }, 'PASSWORD_INVALID'],
    [{ currentPassword: '', newPassword: 'NewPassword456' }, 'CURRENT_PASSWORD_REQUIRED'],
  ] as const)('password change %j returns code %s', async (body, code) => {
    const res = await passwordRoute.POST(
      jsonRequest('http://localhost/api/account/password', 'POST', body, 'en')
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.code).toBe(code);
    if (code === 'PASSWORD_INVALID') expect(json.issue).toBe('tooShort');
  });
});
