import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EMOJI_GENERATION_PROMPT_VERSION,
  getEmojiGenerationCacheKey,
} from '@/lib/prompts/emoji-generation';
import {
  candidateWith,
  generateContentResponse,
  imagePart,
  restoreEnv,
  setEnv,
  snapshotEnv,
  SYNTHETIC_GOOGLE_KEY,
  SYNTHETIC_OPENAI_KEY,
  TINY_PNG_BASE64,
  TINY_PNG_BYTES,
} from '@/test/emoji-image-fixtures';

const sdk = vi.hoisted(() => ({
  constructorCalls: [] as Array<Record<string, unknown>>,
  generateImagesCalls: [] as Array<Record<string, unknown>>,
  generateContentCalls: [] as Array<Record<string, unknown>>,
  imagesGenerateCalls: [] as Array<Record<string, unknown>>,
  uploadFilesCalls: [] as Array<File>,
  generateImagesImpl: (() => undefined) as (params: Record<string, unknown>) => unknown,
  generateContentImpl: (() => undefined) as (params: Record<string, unknown>) => unknown,
  imagesGenerateImpl: (() => undefined) as (params: Record<string, unknown>) => unknown,
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: class GoogleGenAIDouble {
    models = {
      generateImages: async (params: Record<string, unknown>) => {
        sdk.generateImagesCalls.push(params);
        return sdk.generateImagesImpl(params);
      },
      generateContent: async (params: Record<string, unknown>) => {
        sdk.generateContentCalls.push(params);
        return sdk.generateContentImpl(params);
      },
    };

    constructor(options: Record<string, unknown>) {
      sdk.constructorCalls.push(options);
    }
  },
}));

vi.mock('openai', () => ({
  default: class OpenAIDouble {
    images = {
      generate: async (params: Record<string, unknown>) => {
        sdk.imagesGenerateCalls.push(params);
        return sdk.imagesGenerateImpl(params);
      },
    };

    constructor(options: Record<string, unknown>) {
      sdk.constructorCalls.push(options);
    }
  },
}));

// These checks are about the adapter's bytes; normalization has its own tests.
vi.mock('@/lib/services/emoji-image-normalize', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./emoji-image-normalize')>()),
  normalizeEmojiImage: async (input: Buffer) => input,
}));

vi.mock('uploadthing/server', () => ({
  UTApi: class UploadThingDouble {
    async uploadFiles(file: File) {
      sdk.uploadFilesCalls.push(file);
      return { data: { ufsUrl: 'https://3kv5vvupx6.ufs.sh/f/synthetic.png' } };
    }
  },
}));

const { generateAndUploadEmojiAsset, generateEmojiImage } = await import('./emoji-assets');

const PRODUCT = 'Milk';
const DESCRIPTION = 'cold carton';
const ASSET_INPUT = { productName: PRODUCT, description: DESCRIPTION };

const envSnapshot = snapshotEnv();

function expectUnchangedMetadata(
  result: { provider: string; promptVersion: string; cacheKey: string },
  provider: string
) {
  expect(result.provider).toBe(provider);
  if (provider === 'gpt-image') {
    expect(result.promptVersion).toBe('emoji-image-v2-transparent');
    expect(result.cacheKey).toBe('emoji-image-v2-transparent:milk:cold carton');
    return;
  }
  expect(result.promptVersion).toBe(EMOJI_GENERATION_PROMPT_VERSION);
  expect(result.cacheKey).toBe(getEmojiGenerationCacheKey(PRODUCT, DESCRIPTION));
}

beforeEach(() => {
  sdk.constructorCalls.length = 0;
  sdk.generateImagesCalls.length = 0;
  sdk.generateContentCalls.length = 0;
  sdk.imagesGenerateCalls.length = 0;
  sdk.uploadFilesCalls.length = 0;
  sdk.generateImagesImpl = () => ({
    generatedImages: [{ image: { imageBytes: TINY_PNG_BASE64 } }],
  });
  sdk.generateContentImpl = () => generateContentResponse(candidateWith([imagePart()], 'STOP'));
  sdk.imagesGenerateImpl = () => ({ data: [{ b64_json: TINY_PNG_BASE64 }] });
  setEnv({
    AI_PROVIDER: undefined,
    IMAGEN_MODEL: undefined,
    GOOGLE_IMAGE_MODEL: undefined,
    OPENAI_IMAGE_MODEL: undefined,
    GOOGLE_GENAI_API_KEY: SYNTHETIC_GOOGLE_KEY,
    OPENAI_API_KEY: SYNTHETIC_OPENAI_KEY,
  });
});

afterEach(() => {
  restoreEnv(envSnapshot);
});

describe('AC-6 returned model id and unchanged metadata', () => {
  it('reports the default Gemini image model and unchanged metadata', async () => {
    const result = await generateEmojiImage(ASSET_INPUT);

    expect(result.model).toBe('gemini-3.1-flash-lite-image');
    expectUnchangedMetadata(result, 'gemini');
  });

  it('reports the deprecated IMAGEN_MODEL synonym for proven gemini-3.1-flash-image and unchanged metadata', async () => {
    setEnv({ IMAGEN_MODEL: 'gemini-3.1-flash-image' });

    const result = await generateEmojiImage(ASSET_INPUT);

    expect(result.model).toBe('gemini-3.1-flash-image');
    expectUnchangedMetadata(result, 'gemini');
  });

  it('rejects retired imagen-4.0-* and unproven gemini-unknown-image before SDK call', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'imagen-4.0-generate-001' });
    await expect(generateEmojiImage(ASSET_INPUT)).rejects.toThrow(/GOOGLE_IMAGE_MODEL/);

    setEnv({ GOOGLE_IMAGE_MODEL: undefined, IMAGEN_MODEL: 'imagen-4.0-fast-generate-001' });
    await expect(generateEmojiImage(ASSET_INPUT)).rejects.toThrow(/IMAGEN_MODEL/);

    setEnv({ GOOGLE_IMAGE_MODEL: 'gemini-unknown-image', IMAGEN_MODEL: undefined });
    await expect(generateEmojiImage(ASSET_INPUT)).rejects.toThrow(/GOOGLE_IMAGE_MODEL/);

    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.generateContentCalls).toHaveLength(0);
  });

  it('reports the configured Google gemini image model and unchanged metadata', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'gemini-3.1-flash-image' });

    const result = await generateEmojiImage(ASSET_INPUT);

    expect(result.model).toBe('gemini-3.1-flash-image');
    expectUnchangedMetadata(result, 'gemini');
  });

  it('fails closed before SDK call on the default OpenAI model', async () => {
    setEnv({ AI_PROVIDER: 'gpt-image', IMAGEN_MODEL: undefined });

    await expect(generateEmojiImage(ASSET_INPUT)).rejects.toThrow(/OPENAI_IMAGE_MODEL/);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
  });

  it('fails closed before SDK call on a configured OpenAI model', async () => {
    setEnv({ AI_PROVIDER: 'gpt-image', OPENAI_IMAGE_MODEL: 'gpt-image-2' });

    await expect(generateEmojiImage(ASSET_INPUT)).rejects.toThrow(/OPENAI_IMAGE_MODEL/);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
  });

  it('keeps generateAndUploadEmojiAsset metadata for the deprecated synonym path', async () => {
    setEnv({ IMAGEN_MODEL: 'gemini-3.1-flash-image' });
    const asset = await generateAndUploadEmojiAsset(ASSET_INPUT);

    expect(asset.imageUrl).toBe('https://3kv5vvupx6.ufs.sh/f/synthetic.png');
    expect(asset.model).toBe('gemini-3.1-flash-image');
    expectUnchangedMetadata(asset, 'gemini');
    expect(sdk.uploadFilesCalls).toHaveLength(1);
  });

  it('keeps generateAndUploadEmojiAsset metadata for the default generateContent path', async () => {
    const asset = await generateAndUploadEmojiAsset(ASSET_INPUT);

    expect(asset.imageUrl).toBe('https://3kv5vvupx6.ufs.sh/f/synthetic.png');
    expect(asset.model).toBe('gemini-3.1-flash-lite-image');
    expectUnchangedMetadata(asset, 'gemini');
    expect(sdk.uploadFilesCalls).toHaveLength(1);
  });

  it('keeps generateAndUploadEmojiAsset metadata for the Google gemini image path', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'gemini-3.1-flash-image' });

    const asset = await generateAndUploadEmojiAsset(ASSET_INPUT);

    expect(asset.imageUrl).toBe('https://3kv5vvupx6.ufs.sh/f/synthetic.png');
    expect(asset.model).toBe('gemini-3.1-flash-image');
    expectUnchangedMetadata(asset, 'gemini');
    expect(sdk.uploadFilesCalls).toHaveLength(1);
  });

  it('fails closed in generateAndUploadEmojiAsset before OpenAI SDK or upload', async () => {
    setEnv({ AI_PROVIDER: 'gpt-image', OPENAI_IMAGE_MODEL: 'gpt-image-2' });

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/OPENAI_IMAGE_MODEL/);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });
});

describe('AC-8 exactly one adapter attempt per generation', () => {
  it('performs zero generateImages attempts when legacy imagen-4.0-* model is configured', async () => {
    setEnv({ IMAGEN_MODEL: 'imagen-4.0-fast-generate-001' });

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/IMAGEN_MODEL/);

    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.generateContentCalls).toHaveLength(0);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs zero generateImages attempts when GOOGLE_IMAGE_MODEL is retired imagen-4.0-generate-001', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'imagen-4.0-generate-001' });

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/GOOGLE_IMAGE_MODEL/);

    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.generateContentCalls).toHaveLength(0);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs a single generateContent attempt when the SDK call rejects', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'gemini-3.1-flash-image' });
    sdk.generateContentImpl = () => {
      throw new Error('provider unavailable');
    };

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow('provider unavailable');

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs a single generateContent attempt for a blocked soft failure', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'gemini-3.1-flash-image' });
    sdk.generateContentImpl = () =>
      generateContentResponse(candidateWith([imagePart()], 'IMAGE_SAFETY'));

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/blocked/);

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs a single generateContent attempt for a no-image soft failure', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'gemini-3.1-flash-image' });
    sdk.generateContentImpl = () => generateContentResponse({ finishReason: 'STOP' });

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/no-image/);

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs zero images.generate attempts and fails closed on OpenAI when configured', async () => {
    setEnv({ AI_PROVIDER: 'gpt-image', OPENAI_IMAGE_MODEL: 'gpt-image-2' });
    sdk.imagesGenerateImpl = () => {
      throw new Error('provider unavailable');
    };

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/OPENAI_IMAGE_MODEL/);

    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.generateContentCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs zero images.generate attempts on default OpenAI config', async () => {
    setEnv({ AI_PROVIDER: 'gpt-image' });
    sdk.imagesGenerateImpl = () => ({ data: [] });

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/OPENAI_IMAGE_MODEL/);

    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.generateContentCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('uploads the decoded PNG bytes on the gemini image path', async () => {
    setEnv({ GOOGLE_IMAGE_MODEL: 'gemini-3.1-flash-image' });

    const asset = await generateAndUploadEmojiAsset(ASSET_INPUT);

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(1);
    const bytes = Buffer.from(await sdk.uploadFilesCalls[0].arrayBuffer());
    expect(bytes.equals(TINY_PNG_BYTES)).toBe(true);
    expect(asset.imageUrl).toBe('https://3kv5vvupx6.ufs.sh/f/synthetic.png');
  });

  it('performs a single generateContent attempt for the default model when the call rejects', async () => {
    setEnv({ IMAGEN_MODEL: undefined });
    sdk.generateContentImpl = () => {
      throw new Error('provider unavailable');
    };

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow('provider unavailable');

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateContentCalls[0]?.model).toBe('gemini-3.1-flash-lite-image');
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs a single generateContent attempt for the default model on a blocked soft failure', async () => {
    setEnv({ IMAGEN_MODEL: undefined });
    sdk.generateContentImpl = () =>
      generateContentResponse(candidateWith([imagePart()], 'IMAGE_SAFETY'));

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/blocked/);

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('performs zero images.generate attempts for the default OpenAI model', async () => {
    setEnv({ AI_PROVIDER: 'gpt-image', IMAGEN_MODEL: undefined });
    sdk.imagesGenerateImpl = () => {
      throw new Error('provider unavailable');
    };

    await expect(generateAndUploadEmojiAsset(ASSET_INPUT)).rejects.toThrow(/OPENAI_IMAGE_MODEL/);

    expect(sdk.imagesGenerateCalls).toHaveLength(0);
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.generateContentCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(0);
  });

  it('uploads the decoded PNG bytes on the default generateContent path', async () => {
    setEnv({ IMAGEN_MODEL: undefined });

    const asset = await generateAndUploadEmojiAsset(ASSET_INPUT);

    expect(sdk.generateContentCalls).toHaveLength(1);
    expect(sdk.generateContentCalls[0]?.model).toBe('gemini-3.1-flash-lite-image');
    expect(sdk.generateImagesCalls).toHaveLength(0);
    expect(sdk.uploadFilesCalls).toHaveLength(1);
    const bytes = Buffer.from(await sdk.uploadFilesCalls[0].arrayBuffer());
    expect(bytes.equals(TINY_PNG_BYTES)).toBe(true);
  });
});
