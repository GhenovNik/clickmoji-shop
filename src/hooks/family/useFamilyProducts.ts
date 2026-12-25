'use client';

import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PicturePlace } from '@/components/products/PendingEmojiActions';
import { MEMBERSHIP_HEADER } from '@/lib/family/protocol';
import type { ProductCard } from '@/lib/product-card';
import { familyKeys } from '@/lib/query-keys';
import { smartCreate, type CreatePress } from '@/lib/smart-create';
import { familyRefusal, familyRequest, FamilyRequestError } from './family-request';
import { useFamilyRefusal } from './useFamily';

const PICTURE_PATH = '/products/picture';

/** The products of a family, as its list makes, paints and deletes them. */
export function useFamilyProducts(membership: string | null, listId: string) {
  const client = useQueryClient();
  const refuse = useFamilyRefusal();

  return useMemo(() => {
    const headers = membership ? { [MEMBERSHIP_HEADER]: membership } : undefined;
    const createPath = `/lists/${encodeURIComponent(listId)}/products`;

    /** The family is that of the list; the server takes it from there. */
    const create = async (press: CreatePress) => {
      try {
        const result = await smartCreate(press, {
          url: `/api/family${createPath}`,
          headers,
          refusalOf: (answer) => familyRefusal(answer, createPath, membership),
        });
        if (result.kind === 'created' && membership) {
          void client.invalidateQueries({ queryKey: familyKeys.searches(membership) });
        }
        return result;
      } catch (error) {
        refuse(error);
        throw error;
      }
    };

    const pictures: PicturePlace = {
      url: `/api/family${PICTURE_PATH}`,
      headers,
      onRefusal: (answer) => refuse(familyRefusal(answer, PICTURE_PATH, membership)),
    };
    const pictureSaved = () => {
      if (!membership) return;
      void client.invalidateQueries({ queryKey: familyKeys.list(membership, listId) });
      void client.invalidateQueries({ queryKey: familyKeys.searches(membership) });
    };

    /** The product leaves every search at once; the lists and the journal are read again. */
    const forget = async (productId: string) => {
      if (!membership) return;
      const queryKey = familyKeys.searches(membership);
      await client.cancelQueries({ queryKey });
      client.setQueriesData<ProductCard[]>({ queryKey }, (cards) =>
        cards?.filter(({ id }) => id !== productId)
      );
      void client.invalidateQueries({ queryKey: familyKeys.of(membership) });
    };
    const remove = async (productId: string) => {
      try {
        await familyRequest(`/products/${encodeURIComponent(productId)}`, {
          method: 'DELETE',
          membership,
        });
      } catch (error) {
        refuse(error);
        // Another member was first: the product is gone here too, and the person is told.
        if (error instanceof FamilyRequestError && error.code === 'PRODUCT_NOT_FOUND') {
          await forget(productId);
        }
        throw error;
      }
      await forget(productId);
    };

    return { create, remove, pictures, pictureSaved };
  }, [client, listId, membership, refuse]);
}
