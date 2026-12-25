/**
 * The bytes of a request body, or null when there are more than `maxBytes`. A length that the caller
 * declares can only refuse the body earlier: what arrives is counted, and nothing above the limit is
 * kept in memory.
 */
export async function readBodyWithinLimit(
  request: Request,
  maxBytes: number
): Promise<Buffer | null> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) return null;
  }

  if (!request.body) {
    const bytes = Buffer.from(await request.arrayBuffer());
    return bytes.length <= maxBytes ? bytes : null;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
