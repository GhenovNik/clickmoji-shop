const { createHash, generateKeyPairSync, randomUUID, sign } = require('node:crypto');
const { createServer } = require('node:http');

// The letters and the Google of playwright.guest.config.ts, on this machine only (AGE-2113).
// A letter is kept by its address: GET /letters?to=<address>. The browser of a test names the
// Google person in the address of /authorize (`fixture_email`), so tests may run side by side.
// The port is the one local-discovery.cjs sends the application to.
const issuer = 'http://127.0.0.1:4139';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const letters = new Map();
const pending = new Map();
const encoded = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

async function answer(url, body, response) {
  const json = (value) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(value));
  };
  const query = url.searchParams;
  switch (url.pathname) {
    case '/':
      return json({ ready: true });
    case '/letters':
      return json(letters.get(query.get('to')) ?? []);
    case '/emails': {
      const { to, text } = JSON.parse(body);
      const address = [to].flat()[0];
      letters.set(address, [...(letters.get(address) ?? []), text]);
      return json({ id: randomUUID() });
    }
    case '/.well-known/openid-configuration':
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
    case '/jwks':
      return json({
        keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', use: 'sig' }],
      });
    case '/authorize': {
      const redirect = new URL(query.get('redirect_uri'));
      if (redirect.hostname !== 'localhost' || !query.get('fixture_email')) throw new Error();
      const code = randomUUID();
      pending.set(code, {
        challenge: query.get('code_challenge'),
        audience: query.get('client_id'),
        email: query.get('fixture_email'),
      });
      redirect.search = String(new URLSearchParams({ code, state: query.get('state') }));
      return response.writeHead(302, { location: redirect.href }).end();
    }
    case '/token': {
      const form = new URLSearchParams(body);
      const login = pending.get(form.get('code'));
      const verifier = createHash('sha256').update(form.get('code_verifier') ?? '');
      if (!login || !pending.delete(form.get('code'))) throw new Error();
      if (login.challenge !== verifier.digest('base64url')) throw new Error();
      const now = Math.floor(Date.now() / 1000);
      const jwt = `${encoded({ alg: 'RS256', kid: 'fixture' })}.${encoded({
        iss: issuer,
        aud: login.audience,
        sub: `google-${login.email}`,
        iat: now,
        exp: now + 300,
        email: login.email,
        email_verified: true,
        name: 'Fixture Shopper',
      })}`;
      const signature = sign('sha256', Buffer.from(jwt), privateKey).toString('base64url');
      return json({
        access_token: 'local-fixture',
        token_type: 'Bearer',
        id_token: `${jwt}.${signature}`,
      });
    }
    default:
      return response.writeHead(404).end();
  }
}

createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    await answer(new URL(request.url, issuer), Buffer.concat(chunks).toString(), response);
  } catch {
    response.writeHead(400).end();
  }
}).listen(Number(new URL(issuer).port), '127.0.0.1');
