// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconcile } from '@/lib/own-product';
import { deleteOwnProduct, editOwnProduct, readOwnProducts } from '@/lib/own-product-client';
import {
  changedAnswerSchema,
  choiceAnswerSchema,
  deletedAnswerSchema,
  listAnswerSchema,
  savedAnswerSchema,
  type OwnProduct,
} from '@/lib/own-product-schema';

// B3 of AGE-2090: an answer is believed only as a whole. The cases go over the fields of the schema
// itself, so that a field that is added to it is covered without a new case.

const BEFORE = '2026-12-01T10:00:00.000Z';
const AFTER = '2026-12-02T10:00:00.000Z';
const names = { name: 'Чай', nameEn: 'Чай', nameEs: 'Té' };
const pictures = {
  imageUrl: 'https://x.test/a.png',
  imageTextLocale: 'ru',
  localizedImages: { en: 'https://x.test/b.png' },
};
const product = {
  id: 'p1',
  ...names,
  categoryId: 'fruit',
  category: { id: 'fruit', ...names },
  ...pictures,
  isCustom: true,
  hasPicture: true,
  updatedAt: AFTER,
};
const variant = { id: 'v1', ...names, ...pictures, isOwn: false };
const card = {
  id: 'c1',
  ...names,
  ...pictures,
  isCustom: false,
  category: {
    id: 'fruit',
    ...names,
    emoji: '🍎',
    isCustom: false,
    imageUrl: 'https://x.test/c.png',
  },
  variants: [variant],
  match: 'words',
  matchedVariant: variant,
  ofFamily: true,
};

const EDIT = { name: 'Чай', updatedAt: BEFORE };
const change = () => editOwnProduct('me', 'p1', EDIT);
const ENVELOPES = [
  {
    title: 'GET',
    schema: listAnswerSchema,
    status: 200,
    body: { accountId: 'me', products: [product] },
    run: () => readOwnProducts(),
    accepted: { status: 'read' },
    refused: { status: 'unknown' },
  },
  {
    title: 'PATCH 200',
    schema: savedAnswerSchema,
    status: 200,
    // The server leaves the Spanish name empty after a change outside the Spanish interface.
    body: { accountId: 'me', product: { ...product, nameEs: null } },
    run: change,
    accepted: { kind: 'done' },
    refused: { kind: 'reconcile' },
  },
  {
    title: 'PATCH 409 changed',
    schema: changedAnswerSchema,
    status: 409,
    body: {
      code: 'PRODUCT_CHANGED',
      accountId: 'me',
      product: { ...product, name: 'Квас', nameEn: 'Квас' },
    },
    run: change,
    accepted: { kind: 'changed' },
    refused: { kind: 'reconcile' },
  },
  {
    title: 'PATCH 409 choice',
    schema: choiceAnswerSchema,
    status: 409,
    body: {
      code: 'PRODUCT_CHOICE_REQUIRED',
      accountId: 'me',
      productId: 'p1',
      cards: [card],
      canReject: true,
    },
    run: change,
    accepted: { kind: 'choice' },
    refused: { kind: 'reconcile' },
  },
  {
    title: 'DELETE 200',
    schema: deletedAnswerSchema,
    status: 200,
    body: { success: true, accountId: 'me', productId: 'p1' },
    run: () => deleteOwnProduct('me', 'p1'),
    accepted: { kind: 'done', product: null },
    refused: { kind: 'reconcile' },
  },
];

type Path = (string | number)[];
type Def = { type: string; shape?: Record<string, Node>; element?: Node; innerType?: Node };
type Node = { def: Def; safeParse: (value: unknown) => { success: boolean } };
const WRONG = [42, 'soon', true, {}, [], null];

/** Every field of the schema, missing and of a type it refuses. */
function broken(node: Node, sample: unknown, path: Path = []): [string, Path, unknown][] {
  const { def } = node;
  if (def.type === 'nullable' || def.type === 'optional') {
    return broken(def.innerType!, sample, path);
  }
  if (def.type === 'array') return broken(def.element!, (sample as unknown[])[0], [...path, 0]);
  if (def.type !== 'object') return [];
  return Object.entries(def.shape!).flatMap(([key, child]) => {
    // A field that the sample lacks would be a field that no case covers.
    expect(sample, `the sample has no ${[...path, key].join('.')}`).toHaveProperty(key);
    const at = [...path, key];
    const label = at.join('.');
    const cases: [string, Path, unknown][] = [];
    if (child.def.type !== 'optional') cases.push([`${label} is missing`, at, undefined]);
    const wrong = WRONG.find((value) => !child.safeParse(value).success);
    if (wrong !== undefined) {
      cases.push([`${label} is ${JSON.stringify(wrong)}`, at, wrong]);
    }
    return [...cases, ...broken(child, (sample as Record<string, unknown>)[key], at)];
  });
}

/** A copy of `body` with one place changed; `undefined` removes it. */
function changed<T>(body: T, path: Path, value: unknown): T {
  const copy = structuredClone(body) as any;
  const parent = path.slice(0, -1).reduce((node, key) => node[key], copy);
  const key = path[path.length - 1];
  if (value === undefined) delete parent[key];
  else parent[key] = value;
  return copy;
}

const answering = (body: unknown, status: number) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(body, { status }))
  );
afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(ENVELOPES)('$title', (envelope) => {
  const { schema, status, body, run, accepted, refused } = envelope;

  it('is believed as a whole, also with fields that the screen does not know', async () => {
    answering({ ...body, later: 'field' }, status);
    expect(await run()).toMatchObject(accepted);
  });

  it.each(broken(schema as unknown as Node, body))(
    'is not believed when %s',
    async (_title, path, value) => {
      const answer = changed(body, path, value);
      expect(schema.safeParse(answer).success).toBe(false);
      answering(answer, status);
      expect(await run()).toEqual(refused);
    }
  );
});

// Where each envelope carries a product, and what of it the two relations of FR-4 ask.
const WITH_PRODUCT = ENVELOPES.slice(0, 3).map((envelope) => ({
  ...envelope,
  at: (envelope.title === 'GET' ? ['products', 0] : ['product']) as Path,
}));
const cleared = {
  imageUrl: null,
  imageTextLocale: null,
  localizedImages: null,
  isCustom: false,
  hasPicture: false,
};
const CONTRADICTIONS: [string, Partial<Record<keyof OwnProduct, unknown>>][] = [
  ['categoryId is not category.id', { categoryId: 'home' }],
  ['hasPicture is false beside imageUrl', { ...cleared, imageUrl: pictures.imageUrl }],
  ['hasPicture is false beside imageTextLocale', { ...cleared, imageTextLocale: 'ru' }],
  ['hasPicture is false beside a dictionary', { ...cleared, localizedImages: { en: 'x' } }],
  ['hasPicture is false beside isCustom', { ...cleared, isCustom: true }],
  ['the version is not as the server writes it', { updatedAt: '2026-12-02' }],
];

describe.each(WITH_PRODUCT)('$title', ({ body, status, at, run, refused }) => {
  it.each(CONTRADICTIONS)('is not believed when %s', async (_title, values) => {
    const answer = changed(body, at, {
      ...(at.reduce((node: any, key) => node[key], body) as object),
      ...values,
    });
    answering(answer, status);
    expect(await run()).toEqual(refused);
  });
});

describe('the legal edges of a product', () => {
  const read = (values: object) => {
    answering({ accountId: 'me', products: [{ ...product, ...values }] }, 200);
    return readOwnProducts();
  };

  it.each([
    [
      'a hidden former picture behind empty fields',
      { ...cleared, hasPicture: true, localizedImages: {} },
    ],
    ['a cleared picture', cleared],
    ['a cleared picture with an empty dictionary', { ...cleared, localizedImages: {} }],
    ['no Spanish name', { nameEs: null }],
    ['an empty Spanish name', { nameEs: '' }],
    ['a category without a Spanish name', { category: { ...product.category, nameEs: null } }],
    ['a category with an empty Spanish name', { category: { ...product.category, nameEs: '' } }],
  ])('accepts %s', async (_title, values) => {
    expect(await read(values)).toMatchObject({ status: 'read' });
  });

  it.each([null, ''])('accepts a Spanish name %j of a card and of its variant', async (nameEs) => {
    const plain = { ...variant, nameEs };
    const body = ENVELOPES[3].body as object;
    answering(
      {
        ...body,
        cards: [
          {
            ...card,
            nameEs,
            category: { ...card.category, nameEs },
            variants: [plain],
            matchedVariant: plain,
          },
        ],
      },
      409
    );
    expect(await change()).toMatchObject({ kind: 'choice' });
  });
});

describe('a read of a former version', () => {
  const stored = (values: Partial<OwnProduct> = {}) => ({
    ...(product as OwnProduct),
    ...values,
  });
  const read = (one: OwnProduct) => ({
    status: 'read' as const,
    accountId: 'me',
    products: [one],
  });
  const sent = { change: { name: 'Квас' }, updatedAt: AFTER };

  it.each([
    ['other values', stored({ updatedAt: BEFORE })],
    ['the sent values', stored({ name: 'Квас', nameEn: 'Квас', nameEs: null, updatedAt: BEFORE })],
  ])('with %s leaves the outcome unknown', (_title, one) => {
    expect(reconcile(read(one), 'me', 'p1', sent)).toEqual({ kind: 'unknown' });
  });

  it('than the form showed leaves a deletion unknown', () => {
    const former = read(stored({ updatedAt: BEFORE }));
    expect(reconcile(former, 'me', 'p1', null, AFTER)).toEqual({ kind: 'unknown' });
  });

  it('is not the equal or a later one, which follow the table', () => {
    expect(reconcile(read(stored()), 'me', 'p1', sent).kind).toBe('not-saved');
    expect(reconcile(read(stored()), 'me', 'p1', null, AFTER).kind).toBe('not-saved');
    const later = stored({ updatedAt: '2026-12-03T10:00:00.000Z' });
    expect(reconcile(read(later), 'me', 'p1', sent).kind).toBe('conflict');
    expect(reconcile(read(later), 'me', 'p1', null, AFTER).kind).toBe('not-saved');
  });
});

describe('the status of an answer', () => {
  it.each([201, 202, 203, 206])('%i with a whole list is not read', async (status) => {
    for (const products of [[], [product]]) {
      answering({ accountId: 'me', products }, status);
      expect(await readOwnProducts()).toEqual({ status: 'unknown' });
    }
  });

  it.each(
    ENVELOPES.filter((one) => one.status === 200 && one.title !== 'GET').flatMap((one) =>
      [201, 202, 203, 206].map((status) => [one.title, status, one] as const)
    )
  )('%s as %i is no success', async (_title, status, { body, run }) => {
    answering(body, status);
    expect(await run()).toEqual({ kind: 'reconcile' });
  });
});

describe('the cards of a choice', () => {
  const offered = async (...cards: object[]) => {
    answering({ ...ENVELOPES[3].body, cards }, 409);
    return change();
  };
  const of = (match: string, id = 'c1') => ({ ...card, id, match });

  it.each([
    ['exact', 'exact', false],
    ['words', 'fuzzy', true],
    ['fuzzy', 'fuzzy', true],
  ])('%s and %s: may the name be kept is %s', async (first, second, canReject) => {
    expect(await offered(of(first), of(second, 'c2'))).toMatchObject({
      kind: 'choice',
      canReject,
    });
  });

  it.each(['words', 'fuzzy'])('exact beside %s is no choice', async (other) => {
    expect(await offered(of('exact'), of(other, 'c2'))).toEqual({ kind: 'reconcile' });
  });

  it('takes the found variant from the list of the card, by its id', async () => {
    const answer = await offered({ ...card, matchedVariant: { id: 'v1', name: 'Другое' } });
    expect(answer.kind === 'choice' && answer.cards[0].matchedVariant).toEqual(variant);
    expect(await offered({ ...card, matchedVariant: { id: 'v9' } })).toEqual({
      kind: 'reconcile',
    });
  });
});
