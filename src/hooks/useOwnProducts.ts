'use client';

import { replaceEqualDeep, useQuery } from '@tanstack/react-query';
import { keepNewest, type OwnProductList } from '@/lib/own-product';
import { readOwnProducts } from '@/lib/own-product-client';
import { queryKeys } from '@/lib/query-keys';

export class OwnProductsReadError extends Error {
  constructor(readonly signedOut: boolean) {
    super('The own products were not read');
  }
}

/** The person's own products. They are read again every time they are shown. */
export function useOwnProducts() {
  return useQuery({
    queryKey: queryKeys.ownProducts(),
    queryFn: async () => {
      const read = await readOwnProducts();
      if (read.status !== 'read') throw new OwnProductsReadError(read.status === 'signed-out');
      return { accountId: read.accountId, products: read.products };
    },
    // Every writer of this list goes through here, a read in the background and the check of a
    // write alike: a product never goes back to a former version.
    structuralSharing: (shown, read) =>
      replaceEqualDeep(
        shown,
        keepNewest(shown as OwnProductList | undefined, read as OwnProductList)
      ),
    staleTime: 0,
    retry: false,
  });
}
