import { createHash } from 'node:crypto';
import { mapWithConcurrency, probeImageUrl } from '../../src/lib/services/catalog-image-http';
import { canonicalStoredImageKey } from '../../src/lib/services/stored-image-references';
import {
  stopAge1919,
  type Age1919Context,
  type checkAppliedCategories,
  type RetentionReceipt,
} from './age-1919-categories';

async function readImage(name: string, url: string, key: string, kind: 'прежняя' | 'новая') {
  const digest = createHash('sha256');
  const result = await probeImageUrl(url, {
    requireHttps: true,
    fetchImpl: async (input, init) => {
      // The shared probe calls this for both the original request and each redirect.
      const destination = String(input);
      if (canonicalStoredImageKey(destination) !== key) throw new Error('Unexpected image target');
      const response = await fetch(destination, { ...init, redirect: 'manual', cache: 'no-store' });
      if (init?.method !== 'GET' || response.status !== 200 || !response.body) return response;
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            digest.update(chunk);
            controller.enqueue(chunk);
          },
        })
      );
      return new Response(body, { status: response.status, headers: response.headers });
    },
  });
  if (!result.ok) {
    stopAge1919(
      `${name}: ${kind} картинка не подтверждена (${result.kind}, HTTP ${result.status ?? 'UNKNOWN'})`
    );
  }
  return { ...result, sha256: digest.digest('hex') };
}

export async function readOldImages(context: Age1919Context, receipt: RetentionReceipt | null) {
  return mapWithConcurrency(context.pins, 4, async ({ name, expectedImageUrl, key }, index) => {
    const { status, contentType, sha256 } = await readImage(name, expectedImageUrl, key, 'прежняя');
    const expected = receipt?.retained[index];
    if (
      expected &&
      (expected.status !== status ||
        expected.contentType !== contentType ||
        expected.sha256 !== sha256)
    ) {
      stopAge1919(`${name}: содержимое или HTTP-метаданные прежнего URL расходятся с квитанцией`);
    }
    return { status, contentType, sha256 };
  });
}

export async function checkNewImages(images: Awaited<ReturnType<typeof checkAppliedCategories>>) {
  await mapWithConcurrency(images, 4, async ({ name, url, key, imageSha256 }) => {
    const result = await readImage(name, url, key, 'новая');
    if (result.format !== 'webp' || result.sha256 !== imageSha256) {
      stopAge1919(`${name}: новая картинка не совпадает с принятым WebP`);
    }
  });
}
