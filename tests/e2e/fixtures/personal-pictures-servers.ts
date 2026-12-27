import { createServer } from 'node:http';
import path from 'node:path';
import sharp from 'sharp';

// The servers of playwright.personal-pictures.config.ts and the Google they ask (AGE-2098). One name
// for the servers, so the browser keeps one session for them.
export const PICTURES_DB_ENV = 'PERSONAL_PICTURES_E2E_DATABASE_URL';
export const ON = 'http://127.0.0.1:3227';
export const OFF = 'http://127.0.0.1:3228';
export const ADMIN_ONLY = 'http://127.0.0.1:3229';
export const OTHER_VALUE = 'http://127.0.0.1:3230';
/** `GOOGLE_GEMINI_BASE_URL` of the servers: the SDK of Google asks here and nowhere else. */
export const FAKE_GOOGLE_ORIGIN = 'http://127.0.0.1:3231';

/** Pictures of products that are in the repository. */
export const PRODUCT_PICTURES = {
  apple: 'src/assets/landing/apple.webp',
  bread: 'src/assets/landing/bread.webp',
  milk: 'src/assets/landing/milk.webp',
  honey: 'docs/emoji-batches/style-refs/honey.webp',
  zucchini: 'docs/emoji-batches/style-refs/zucchini.webp',
} as const;
export type ProductPicture = keyof typeof PRODUCT_PICTURES;
export const pictureFile = (name: ProductPicture) =>
  path.join(process.cwd(), PRODUCT_PICTURES[name]);

export type GoogleAnswer = 'picture' | 'blocked' | 'empty' | 'unavailable';

/** A fake of Google's image model on this machine. It costs nothing and knows nobody. */
export async function startFakeGoogle() {
  const google = {
    /** How the next calls end. */
    answer: 'picture' as GoogleAnswer,
    picture: 'honey' as ProductPicture,
    /** While set, a call waits for it: the wait of a picture that the test controls. */
    hold: null as Promise<void> | null,
    asked: 0,
    /** The photo of each call that had one, as it arrived. */
    photos: [] as Buffer[],
    close: async () => {},
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      // A failure here would look like a slow Google, so it ends the connection.
      reply(Buffer.concat(chunks).toString(), response).catch(() => response.destroy());
    });
  });
  async function reply(sent: string, response: import('node:http').ServerResponse) {
    google.asked += 1;
    const parts: { inlineData?: { data: string } }[] =
      JSON.parse(sent).contents?.flatMap((content: { parts?: [] }) => content.parts ?? []) ?? [];
    for (const part of parts) {
      if (part.inlineData) google.photos.push(Buffer.from(part.inlineData.data, 'base64'));
    }
    const { answer, picture } = google;
    await google.hold;
    const json = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    const usageMetadata = {
      promptTokenCount: 80,
      candidatesTokenCount: 1_120,
      totalTokenCount: 1_200,
    };
    if (answer === 'unavailable') {
      return json(503, { error: { code: 503, status: 'UNAVAILABLE', message: 'fake' } });
    }
    if (answer === 'blocked') {
      return json(200, { candidates: [{ finishReason: 'IMAGE_SAFETY' }], usageMetadata });
    }
    if (answer === 'empty') {
      return json(200, {
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'no' }] } }],
        usageMetadata,
      });
    }
    const png = await sharp(pictureFile(picture))
      .flatten({ background: '#ffffff' })
      .resize(512, 512)
      .png()
      .toBuffer();
    json(200, {
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }],
          },
        },
      ],
      usageMetadata,
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(new URL(FAKE_GOOGLE_ORIGIN).port), '127.0.0.1', resolve);
  });
  google.close = () => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  };
  return google;
}
