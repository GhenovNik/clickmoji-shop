import { test, expect, type Page } from '@playwright/test';

function randomEmail() {
  return `qa_${Date.now()}_${Math.floor(Math.random() * 100000)}@example.com`;
}

/**
 * Resolves when the register form can be filled in. The providers of the app mount the page again
 * once the session is known, which empties the form; the mounted page then asks for the sign-in
 * providers from an effect. So the form is ready at the first such request after a session answer.
 */
function registerFormReady(page: Page) {
  return new Promise<void>((resolve) => {
    let sessionKnown = false;
    page.on('response', (response) => {
      if (new URL(response.url()).pathname === '/api/auth/session') sessionKnown = true;
    });
    page.on('request', (request) => {
      if (sessionKnown && new URL(request.url()).pathname === '/api/auth/providers') resolve();
    });
  });
}

test.describe('Auth flows', () => {
  test('redirects anonymous user from protected page to login', async ({ page }) => {
    await page.goto('/lists');
    await expect(page).toHaveURL(/\/login/);
  });

  test('registers user and signs in unless the email must be verified', async ({ page }) => {
    const email = randomEmail();
    const password = 'Qwerty123!';

    const ready = registerFormReady(page);
    await page.goto('/register');
    await ready;
    await page.fill('#name', 'QA User');
    await page.fill('#email', email);
    await page.fill('#password', password);
    await page.fill('#confirmPassword', password);
    const registered = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/auth/register' &&
        response.request().method() === 'POST'
    );
    await page.click('button[type="submit"]');

    // The answer of the server decides the branch, so a failed sign-in cannot pass as the other one.
    const response = await registered;
    expect(response.status()).toBe(201);
    const { requiresEmailVerification } = await response.json();
    expect(typeof requiresEmailVerification).toBe('boolean');

    if (requiresEmailVerification) {
      await expect(page).toHaveURL('/login?registered=verify');
      await expect(
        page.getByText('Регистрация успешна! Проверьте почту и подтвердите электронную почту.')
      ).toBeVisible();
      return;
    }

    await expect(page).toHaveURL('/');
    const session = await page.request.get('/api/auth/session');
    expect(session.ok()).toBeTruthy();
    expect((await session.json())?.user?.email).toBe(email);
  });

  test('forgot-password endpoint returns generic response', async ({ page }) => {
    await page.goto('/forgot-password');
    await page.fill('#email', randomEmail());
    await page.click('button[type="submit"]');
    await expect(page.getByText(/Если адрес существует/i)).toBeVisible();
  });
});
