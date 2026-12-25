import { createServer } from 'node:http';

/** Where the application under test asks for a draft: GOOGLE_GEMINI_BASE_URL of its server. */
export const FAKE_PROVIDER_ORIGIN = 'http://127.0.0.1:3199';

export type FakeDraft = { nameRu: string; nameEn: string; categoryName: string };
/** The answer about the lines of an import; `line` counts from 1 among the lines it was asked for. */
export type FakeLines = (FakeDraft & { line: number })[];

/** The provider of texts on this machine. It answers with `draft`, costs nothing and knows nobody. */
export async function startFakeProvider() {
  const provider = { draft: null as FakeDraft | FakeLines | null, asked: 0, close: async () => {} };
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      provider.asked += 1;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: JSON.stringify(provider.draft) }] },
              finishReason: 'STOP',
              index: 0,
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
        })
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(new URL(FAKE_PROVIDER_ORIGIN).port), '127.0.0.1', resolve);
  });
  provider.close = () => new Promise((resolve) => server.close(() => resolve()));
  return provider;
}
