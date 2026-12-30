import process from 'node:process';
import { GoogleGenAI } from '@google/genai';
import { getVercelOidcToken } from '@vercel/oidc';
import { ExternalAccountClient, GoogleAuth, OAuth2Client } from 'google-auth-library';
import { textAiErrorLog } from './text-ai-errors';

const VERTEX_LOCATION = 'global';
const VERTEX_BASE_URL = 'https://aiplatform.googleapis.com/';
const CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const AUTH_TIMEOUT_MS = 5_000;

const PROJECT = 'GCP_PROJECT_ID';
const NUMBER = 'GCP_PROJECT_NUMBER';
const ACCOUNT = 'GCP_SERVICE_ACCOUNT_EMAIL';
const POOL = 'GCP_WORKLOAD_IDENTITY_POOL_ID';
const PROVIDER = 'GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID';

type VertexAccess =
  | { mode: 'vertex-adc'; project: string }
  | {
      mode: 'vertex-oidc';
      project: string;
      projectNumber: string;
      serviceAccount: string;
      pool: string;
      provider: string;
    };

export type GoogleAiAccess = { mode: 'api-key'; apiKey: string } | VertexAccess;
type KeySource = 'image' | 'text' | 'batch';

function notConfigured(...settings: string[]) {
  console.error({ code: 'GOOGLE_AI_NOT_CONFIGURED', settings });
  return undefined;
}

export function readGoogleAiAccessMode() {
  return process.env.GOOGLE_AI_ACCESS?.trim() || 'api-key';
}

export function readGoogleAiAccess(
  source: KeySource,
  explicitKey?: string
): GoogleAiAccess | undefined {
  const mode = readGoogleAiAccessMode();
  if (mode === 'api-key') {
    const apiKey =
      explicitKey ??
      (source === 'image'
        ? process.env.GOOGLE_GENAI_API_KEY
        : source === 'batch'
          ? process.env.GEMINI_API_KEY
          : process.env.GOOGLE_GENAI_API_KEY || process.env.GEMINI_API_KEY);
    // Text callers historically check truthiness, including whitespace in an explicitly set key.
    if (apiKey && (source === 'text' || apiKey.trim())) return { mode, apiKey };
    return notConfigured(
      ...(source === 'image'
        ? ['GOOGLE_GENAI_API_KEY']
        : source === 'batch'
          ? ['GEMINI_API_KEY']
          : ['GOOGLE_GENAI_API_KEY', 'GEMINI_API_KEY'])
    );
  }
  if (mode !== 'vertex-oidc' && mode !== 'vertex-adc') return notConfigured('GOOGLE_AI_ACCESS');

  const project = process.env[PROJECT]?.trim();
  if (mode === 'vertex-adc') return project ? { mode, project } : notConfigured(PROJECT);

  const projectNumber = process.env[NUMBER]?.trim();
  const serviceAccount = process.env[ACCOUNT]?.trim();
  const pool = process.env[POOL]?.trim();
  const provider = process.env[PROVIDER]?.trim();
  if (!project || !projectNumber || !serviceAccount || !pool || !provider) {
    return notConfigured(
      ...[
        !project && PROJECT,
        !projectNumber && NUMBER,
        !serviceAccount && ACCOUNT,
        !pool && POOL,
        !provider && PROVIDER,
      ].filter((setting): setting is string => Boolean(setting))
    );
  }
  return { mode, project, projectNumber, serviceAccount, pool, provider };
}

/** Remove the inherited key before planning or starting a subprocess. */
export function takeGoogleBatchKey() {
  const inheritedKey =
    readGoogleAiAccessMode() === 'api-key' ? process.env.GEMINI_API_KEY : undefined;
  delete process.env.GEMINI_API_KEY;
  return inheritedKey;
}

export async function readGoogleBatchAccess(
  readKeychain?: () => Promise<string | undefined>,
  inheritedKey?: string
) {
  if (readGoogleAiAccessMode() !== 'api-key') return readGoogleAiAccess('batch');
  const apiKey = readKeychain ? await readKeychain() : inheritedKey;
  return readGoogleAiAccess('batch', apiKey ?? '');
}

export class GoogleAiLoginError extends Error {
  constructor() {
    super('Google AI login unavailable');
    this.name = 'GoogleAiLoginError';
  }
}

export function createGoogleKeyClient({ apiKey }: { apiKey: string }) {
  // Preserve the SDK defaults and the exact key supplied by legacy callers.
  return new GoogleGenAI({ apiKey });
}

async function getVertexAccessToken(access: VertexAccess, signal: AbortSignal) {
  const scopes = [CLOUD_SCOPE];
  const transporterOptions = { signal, timeout: AUTH_TIMEOUT_MS };
  if (access.mode === 'vertex-adc') {
    const auth = new GoogleAuth({
      projectId: access.project,
      scopes,
      clientOptions: { transporterOptions },
    });
    return auth.getAccessToken();
  }

  const { projectNumber, pool, provider, serviceAccount } = access;
  const auth = ExternalAccountClient.fromJSON({
    type: 'external_account',
    audience: `//iam.googleapis.com/projects/${projectNumber}/locations/global/workloadIdentityPools/${pool}/providers/${provider}`,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccount}:generateAccessToken`,
    subject_token_supplier: {
      getSubjectToken: async () => {
        signal.throwIfAborted();
        const token = await getVercelOidcToken();
        signal.throwIfAborted();
        if (!token?.trim()) throw new GoogleAiLoginError();
        return token;
      },
    },
    scopes,
    transporterOptions,
  });
  if (!auth) return undefined;
  // google-auth-library 10.5.0 gives STS its own transporter, ignoring these options.
  // Share the per-login transporter so STS and impersonation both honour the abort signal.
  auth['stsCredential']['transporter'] = auth.transporter;
  return (await auth.getAccessToken()).token;
}

export async function createGoogleVertexClient(
  access: VertexAccess,
  signal?: AbortSignal,
  sendBy?: number
) {
  const controller = new AbortController();
  const authSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let onAbort: (() => void) | undefined;
  const timeoutMs =
    sendBy === undefined ? AUTH_TIMEOUT_MS : Math.min(AUTH_TIMEOUT_MS, sendBy - Date.now());
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    authSignal.throwIfAborted();
    if (timeoutMs <= 0) throw new GoogleAiLoginError();
    const stopped = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new GoogleAiLoginError());
      authSignal.addEventListener('abort', onAbort, { once: true });
    });
    const token = await Promise.race([getVertexAccessToken(access, authSignal), stopped]);
    authSignal.throwIfAborted();
    if (!token?.trim() || (sendBy !== undefined && Date.now() >= sendBy)) {
      throw new GoogleAiLoginError();
    }

    // The SDK may add these headers asynchronously. It gets a pre-acquired bearer token
    // with no refresh credentials, so this cannot invoke ADC, STS, or impersonation again.
    const authClient = new OAuth2Client();
    authClient.setCredentials({ access_token: token });
    return new GoogleGenAI({
      vertexai: true,
      project: access.project,
      location: VERTEX_LOCATION,
      apiVersion: 'v1beta1',
      httpOptions: { baseUrl: VERTEX_BASE_URL },
      googleAuthOptions: { authClient, projectId: access.project },
    });
  } catch {
    console.error({ code: 'GOOGLE_AI_LOGIN_UNAVAILABLE' });
    throw new GoogleAiLoginError();
  } finally {
    clearTimeout(timer);
    if (onAbort) authSignal.removeEventListener('abort', onAbort);
  }
}

export function logVertexModelRejection(error: unknown, model: string): boolean {
  const failure = textAiErrorLog(error);
  const code = typeof failure === 'string' ? failure : failure.code;
  if (
    code === '403' ||
    code === '404' ||
    (code === '400' && typeof failure !== 'string' && failure.status === 'FAILED_PRECONDITION')
  ) {
    console.error({ code: 'GOOGLE_VERTEX_MODEL_REFUSED', model, status: Number(code) });
    return true;
  }
  return false;
}

/** Pending products claim their one dispatch only after this preflight. */
export async function preparePendingGoogleImage(signal: AbortSignal) {
  if (readGoogleAiAccessMode() === 'api-key') return undefined;
  const access = readGoogleAiAccess('image');
  if (!access || access.mode === 'api-key') throw new GoogleAiLoginError();
  const start = Date.now();
  const client = await createGoogleVertexClient(access, signal);
  return { client, loginMs: Math.max(0, Date.now() - start) };
}
