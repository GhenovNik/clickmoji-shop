// The statements of `lockVisibleCards` for the fakes of the database. The locks hold nothing here,
// and the rule of visibility is the one of the real query: the shared catalogue and own rows.

type Card = { id: string; isGlobal?: boolean; createdById?: string | null };
type Variant = { id: string; productId: string; createdById?: string | null };
type Values = { values: unknown[] };

/** The rows such a statement returns, or null when the query is another one. */
export function answerVisibleCards(
  query: readonly string[],
  values: unknown[],
  products: readonly Card[],
  variants: readonly Variant[]
): object[] | null {
  const sql = query.join('?');
  const ids = () => (values[0] as Values).values;
  if (/FOR KEY SHARE/.test(sql)) return [];
  const table = /^\s*SELECT (p\.id|v\.id, v\."productId") FROM/.exec(sql)?.[1];
  if (!table) return null;
  const userId = (values[1] as Values).values[0];
  const visible = (product: Card | undefined) =>
    !!product && (product.isGlobal === true || product.createdById === userId);
  if (table === 'p.id') {
    return products
      .filter((product) => ids().includes(product.id) && visible(product))
      .map(({ id }) => ({ id }));
  }
  return variants
    .filter(
      (variant) =>
        ids().includes(variant.id) &&
        visible(products.find(({ id }) => id === variant.productId)) &&
        (!variant.createdById || variant.createdById === userId)
    )
    .map(({ id, productId }) => ({ id, productId }));
}
