import { createUploadthing, type FileRouter } from 'uploadthing/next';
import { requireAdmin } from '@/lib/auth-guards';

const f = createUploadthing();

export const ourFileRouter = {
  // Custom product and category images are restricted to administrators.
  productImage: f({ image: { maxFileSize: '2MB', maxFileCount: 1 } })
    .middleware(async () => {
      const guard = await requireAdmin();

      if (guard instanceof Response) {
        throw new Error('Unauthorized: Admin access required');
      }

      return { userId: guard.session.user.id };
    })
    .onUploadComplete(async ({ file }) => {
      return { url: file.ufsUrl };
    }),
} satisfies FileRouter;

export type OurFileRouter = typeof ourFileRouter;
