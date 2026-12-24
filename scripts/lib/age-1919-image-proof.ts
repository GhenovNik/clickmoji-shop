import { createHash } from 'node:crypto';
import { mapWithConcurrency, probeImageUrl } from '../../src/lib/services/catalog-image-http';
import { canonicalStoredImageKey } from '../../src/lib/services/stored-image-references';
import {
  isGoneStatus,
  stopAge1919,
  type Age1919Context,
  type OldImageProof,
  type checkAppliedCategories,
  type RetentionReceipt,
} from './age-1919-categories';

async function probeImage(url: string, key: string) {
  const digest = createHash('sha256');
  let headStatus: number | undefined;
  const result = await probeImageUrl(url, {
    requireHttps: true,
    fetchImpl: async (input, init) => {
      // The shared probe calls this for both the original request and each redirect.
      const destination = String(input);
      if (canonicalStoredImageKey(destination) !== key) throw new Error('Unexpected image target');
      const response = await fetch(destination, { ...init, redirect: 'manual', cache: 'no-store' });
      if (init?.method === 'HEAD') headStatus = response.status;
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
  return { result, headStatus, sha256: digest.digest('hex') };
}

function stopUnproven(
  name: string,
  kind: 'прежняя' | 'новая',
  result: { kind: string; status?: number }
): never {
  stopAge1919(
    `${name}: ${kind} картинка не подтверждена (${result.kind}, HTTP ${result.status ?? 'UNKNOWN'})`
  );
}

async function readOldImage(name: string, url: string, key: string): Promise<OldImageProof> {
  const { result, headStatus, sha256 } = await probeImage(url, key);
  // The shared probe lets HEAD 405 and 501 pass; an old picture is proven only when HEAD and GET agree.
  if (result.status !== undefined && headStatus !== result.status) {
    return stopUnproven(name, 'прежняя', { ...result, kind: 'HEAD_GET_MISMATCH' });
  }
  if (result.ok) return { status: 200, contentType: result.contentType, sha256 };
  // HEAD and GET agree that the file is gone: there is nothing to keep, so it does not hold the replacement.
  if (result.kind === 'NON_200_HTTP' && isGoneStatus(result.status))
    return { status: result.status };
  return stopUnproven(name, 'прежняя', result);
}

export async function readOldImages(context: Age1919Context, receipt: RetentionReceipt | null) {
  return mapWithConcurrency(context.pins, 4, async ({ name, expectedImageUrl, key }, index) => {
    const proof = await readOldImage(name, expectedImageUrl, key);
    const expected = receipt?.retained[index];
    if (
      expected &&
      (expected.status !== proof.status ||
        expected.contentType !== proof.contentType ||
        expected.sha256 !== proof.sha256)
    ) {
      stopAge1919(`${name}: содержимое или HTTP-метаданные прежнего URL расходятся с квитанцией`);
    }
    return proof;
  });
}

export async function checkNewImages(images: Awaited<ReturnType<typeof checkAppliedCategories>>) {
  await mapWithConcurrency(images, 4, async ({ name, url, key, imageSha256 }) => {
    const { result, sha256 } = await probeImage(url, key);
    if (!result.ok) return stopUnproven(name, 'новая', result);
    if (result.format !== 'webp' || sha256 !== imageSha256) {
      stopAge1919(`${name}: новая картинка не совпадает с принятым WebP`);
    }
  });
}
