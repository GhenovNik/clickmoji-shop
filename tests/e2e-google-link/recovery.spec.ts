import { withCleanup } from '../../src/test/disposable-cleanup';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { PrismaClient } from '../../src/test/playwright-prisma';
import { PrismaPg } from '@prisma/adapter-pg';
import { expect, test, type BrowserContext } from '@playwright/test';
import bcrypt from 'bcryptjs';

const issuer = 'http://127.0.0.1:4139';
const app = 'http://127.0.0.1:4138';
const clientId = 'local-google-link-client';

function localProvider(email: string, subject: string) {
  const captured: { resetUrl?: string; verifyUrl?: string } = {};
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pending = new Map<string, string>();
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', issuer);
    const json = (body: unknown) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(body));
    };
    const body = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString();
    };

    try {
      if (url.pathname === '/.well-known/openid-configuration') {
        return json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['RS256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        });
      }
      if (url.pathname === '/jwks') {
        return json({
          keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', use: 'sig' }],
        });
      }
      if (url.pathname === '/authorize') {
        const { searchParams } = url;
        const redirect = `${app}/api/auth/callback/google`;
        const challenge = searchParams.get('code_challenge');
        const state = searchParams.get('state');
        if (
          searchParams.get('redirect_uri') !== redirect ||
          searchParams.get('client_id') !== clientId ||
          searchParams.get('code_challenge_method') !== 'S256' ||
          !challenge ||
          !state
        ) {
          throw new Error('Invalid fixture authorization request');
        }
        const code = randomUUID();
        pending.set(code, challenge);
        response.writeHead(302, {
          location: `${redirect}?${new URLSearchParams({ code, state })}`,
        });
        return response.end();
      }
      if (url.pathname === '/token') {
        const form = new URLSearchParams(await body());
        const code = form.get('code') ?? '';
        const challenge = createHash('sha256')
          .update(form.get('code_verifier') ?? '')
          .digest('base64url');
        if (pending.get(code) !== challenge || !pending.delete(code))
          throw new Error('Invalid fixture PKCE');
        const now = Math.floor(Date.now() / 1000);
        const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const jwt = `${encoded({ alg: 'RS256', kid: 'fixture' })}.${encoded({
          iss: issuer,
          aud: clientId,
          sub: subject,
          iat: now,
          exp: now + 300,
          email: email.toLowerCase(),
          email_verified: true,
          name: 'Fixture Shopper',
        })}`;
        return json({
          access_token: 'local-fixture',
          token_type: 'Bearer',
          id_token: `${jwt}.${sign('sha256', Buffer.from(jwt), privateKey).toString('base64url')}`,
        });
      }
      if (url.pathname === '/emails') {
        const sent = JSON.parse(await body()) as { to: string | string[]; text: string };
        const recipients = [sent.to].flat();
        const link = sent.text.match(
          /http:\/\/127\.0\.0\.1:4138\/(?:reset-password|api\/auth\/verify)\?[^\s]+/
        )?.[0];
        if (recipients.length !== 1 || recipients[0] !== email || !link)
          throw new Error('Unexpected fixture email');
        if (new URL(link).pathname === '/reset-password') captured.resetUrl = link;
        else captured.verifyUrl = link;
        return json({ id: 'local-email-fixture' });
      }
      response.writeHead(404).end();
    } catch {
      response.writeHead(400).end();
    }
  });
  return { captured, server };
}

async function blockOffsiteRequests(context: BrowserContext) {
  await context.route('**/*', (route) => {
    const origin = new URL(route.request().url()).origin;
    return origin === app || origin === issuer ? route.continue() : route.abort();
  });
}

test('recovers a mixed-case passwordless account, links Google and signs in again', async ({
  page,
  browser,
}) => {
  const email = `Historical-${randomUUID()}@example.test`;
  const subject = `google-fixture-${randomUUID()}`;
  const password = 'Fixture-password-2026!';
  const database = process.env.GOOGLE_LINK_FIXTURE_DATABASE_URL!;
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: database }) });
  const { captured, server } = localProvider(email, subject);
  const users: string[] = [];
  const run = async () => {
    const fixture = await prisma.user.create({ data: { email, emailVerified: new Date() } });
    users.push(fixture.id);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(4139, '127.0.0.1', resolve);
    });
    await blockOffsiteRequests(page.context());
    await page.goto('/login');
    await page.getByRole('button', { name: 'Войти через Google' }).click();
    await expect(page.getByText(/Google не привязан к этому аккаунту/)).toBeVisible();
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: fixture.id } })).googleSubject
    ).toBeNull();

    await page.getByRole('link', { name: 'Забыли пароль?' }).click();
    await page.waitForURL('**/forgot-password');
    await page.waitForLoadState('networkidle');
    await page.locator('#email').fill(email.toLowerCase());
    const forgot = page.waitForResponse(
      (response) =>
        response.url() === `${app}/api/auth/forgot-password` &&
        response.request().method() === 'POST'
    );
    await page.getByRole('button', { name: 'Отправить ссылку' }).click();
    expect((await forgot).status()).toBe(200);
    await expect(page.getByText(/Если адрес существует/)).toBeVisible();
    await expect.poll(() => captured.resetUrl).toBeTruthy();
    await page.goto(captured.resetUrl!);
    await page.waitForLoadState('networkidle');
    await page.getByLabel('Новый пароль', { exact: true }).fill(password);
    await page.getByLabel('Подтвердите пароль', { exact: true }).fill(password);
    await page.getByRole('button', { name: 'Сменить пароль' }).click();
    await expect(page).toHaveURL(/\/login\?reset=success/);

    await page.locator('#email').fill(email.toLowerCase());
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page).not.toHaveURL(/\/login/);
    const recovered = await prisma.user.findUniqueOrThrow({ where: { id: fixture.id } });
    expect(recovered.password).toBeTruthy();

    await page.goto('/account');
    await page.getByRole('button', { name: 'Вход и пароль' }).click();
    const linkStart = page.waitForResponse(
      (response) =>
        response.url() === `${app}/api/auth/signin/google` &&
        response.request().method() === 'POST',
      { timeout: 10_000 }
    );
    await page.getByRole('button', { name: 'Привязать Google' }).click();
    expect((await linkStart).status()).toBe(200);
    await expect(page).toHaveURL(`${app}/account?google=linked`);
    await expect(page.getByText('Google привязан', { exact: true })).toBeVisible();
    const linked = await prisma.user.findUniqueOrThrow({ where: { id: fixture.id } });
    expect(linked).toMatchObject({ email, password: recovered.password, googleSubject: subject });

    const fresh = await browser.newContext({ baseURL: app, locale: 'ru-RU' });
    try {
      await blockOffsiteRequests(fresh);
      const login = await fresh.newPage();
      await login.goto('/login?callbackUrl=%2Faccount');
      await login.getByRole('button', { name: 'Войти через Google' }).click();
      await login.getByRole('button', { name: 'Вход и пароль' }).click();
      await expect(login.getByText('Google привязан', { exact: true })).toBeVisible();
      expect((await (await fresh.request.get('/api/account')).json()).user.id).toBe(fixture.id);
    } finally {
      await fresh.close();
    }
  };
  await withCleanup(run, {
    server: () => new Promise<void>((resolve) => server.close(() => resolve())),
    users: () => prisma.user.deleteMany({ where: { id: { in: users } } }),
    client: () => prisma.$disconnect(),
  });
});

test('resends and confirms verification for a mixed-case account', async ({ page }) => {
  const email = `Unverified-${randomUUID()}@example.test`;
  const password = 'Fixture-password-2026!';
  const database = process.env.GOOGLE_LINK_FIXTURE_DATABASE_URL!;
  const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: database }) });
  const { captured, server } = localProvider(email, 'unused-fixture-subject');
  const users: string[] = [];
  const run = async () => {
    const fixture = await prisma.user.create({
      data: { email, password: await bcrypt.hash(password, 12) },
    });
    users.push(fixture.id);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject).listen(4139, '127.0.0.1', resolve);
    });
    await blockOffsiteRequests(page.context());
    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Войти через Google' })).toBeEnabled();
    await page.locator('#email').fill(email.toLowerCase());
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await page.getByRole('button', { name: 'Отправить письмо еще раз' }).click();
    await expect.poll(() => captured.verifyUrl).toBeTruthy();
    await page.goto(captured.verifyUrl!);
    await expect(page).toHaveURL(/\/login\?verified=true/);
    await expect(page.getByText(/Электронная почта подтверждена/)).toBeVisible();
    expect(
      (await prisma.user.findUniqueOrThrow({ where: { id: fixture.id } })).emailVerified
    ).toBeTruthy();

    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Войти через Google' })).toBeEnabled();
    await page.locator('#email').fill(email.toLowerCase());
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page).not.toHaveURL(/\/login/);
    expect((await (await page.request.get('/api/account')).json()).user.id).toBe(fixture.id);
  };
  await withCleanup(run, {
    server: () => new Promise<void>((resolve) => server.close(() => resolve())),
    users: () => prisma.user.deleteMany({ where: { id: { in: users } } }),
    client: () => prisma.$disconnect(),
  });
});
