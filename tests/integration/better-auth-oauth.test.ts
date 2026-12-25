import type { DiagnosticRecord } from '../../packages/pgstencil/src/diagnostics.ts';
import { test, expect } from 'vitest';
import { resolve } from 'node:path';
import { createTestContext } from '../../packages/pgstencil/src/testing.ts';
import { queryDatabase } from '../../packages/pgstencil/src/postgres.ts';
import {
  mockOAuthServer,
  endpointPaths,
  betterAuthCredentials as allOAuthCredentials,
  type GrantOptions,
} from '../support/oauth-server.ts';
import { bundleDeterministicApp } from '../support/better-auth-bundle.ts';
import type { AuthOptions } from '../../packages/auth/src/better-auth.ts';
import { identityEmail } from '../../packages/auth/src/better-auth-email.ts';
import {
  providers,
  type Provider,
} from '../../examples/better-auth/src/oauth.ts';

const origin = 'https://auth.example.test';
const built = bundleDeterministicApp('better-auth-oauth-test');
async function fixture(
  policy: 'single' | 'multiple' = 'multiple',
  accountLinking: 'explicit' | 'same-email' = 'explicit',
  emailPolicy: Pick<
    AuthOptions,
    | 'trustedEmailProviders'
    | 'allowMissingEmail'
    | 'rememberLoginMethod'
    | 'diagnostics'
    | 'hooks'
    | 'waitUntil'
  > = {},
) {
  const context = await createTestContext({
    migrations: resolve('packages/auth/better-auth-migrations'),
    seed: 'better-auth-oauth',
  });
  const provider = await mockOAuthServer({
    betterAuth: true,
    now: () => context.time.now(),
  });
  const destinations: string[] = [];
  const outboundFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const path = endpointPaths[url.origin + url.pathname];
    if (!path)
      throw new Error(`Unexpected provider URL: ${url.origin}${url.pathname}`);
    destinations.push(url.origin + url.pathname);
    return fetch(new Request(provider.origin + path + url.search, request));
  };
  const app = (await built).createDeterministicApp({
    ...context,
    databaseUrl: context.database.url,
    origin,
    secret: 'better-auth-local-oauth-secret-32-characters',
    sessionPolicy: policy,
    accountLinking,
    ...emailPolicy,
    oauth: allOAuthCredentials,
    outboundFetch,
  });
  const request = (path: string, init?: RequestInit, ip?: string) =>
    app.fetch(
      new Request(origin + path, init),
      ip ? { incoming: { socket: { remoteAddress: ip } } } : undefined,
    );
  let ip = 0;
  const browser = async () => {
    const csrfResponse = await request('/api/auth/csrf');
    const csrf = ((await csrfResponse.json()) as { csrf: string }).csrf;
    const jar = new Map<string, string>();
    const accept = (response: Response) => {
      for (const raw of response.headers.getSetCookie()) {
        const [pair] = raw.split(';');
        const pos = pair!.indexOf('=');
        jar.set(pair!.slice(0, pos), pair!.slice(pos + 1));
      }
      return response;
    };
    accept(csrfResponse);
    const cookie = () =>
      [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
    const address = `192.0.2.${++ip}`;
    return {
      jar,
      cookie,
      post: async (path: string, body: object) =>
        accept(
          await request(
            '/api/auth/' + path,
            {
              method: 'POST',
              headers: {
                origin,
                cookie: cookie(),
                'x-csrf-token': csrf,
                'content-type': 'application/json',
              },
              body: JSON.stringify(body),
            },
            address,
          ),
        ),
      get: async (path: string) =>
        accept(await request(path, { headers: { cookie: cookie() } })),
      follow: async (callback: URL) =>
        accept(
          await request(callback.pathname + callback.search, {
            headers: { cookie: cookie() },
          }),
        ),
    };
  };
  return {
    ...context,
    app,
    provider,
    destinations,
    browser,
    request,
    async close() {
      await app.close();
      await provider.close();
      await context.close();
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
type Browser = Awaited<ReturnType<Fixture['browser']>>;
async function start(browser: Browser, provider: Provider, link = false) {
  const response = await browser.post(link ? 'link-social' : 'sign-in/social', {
    provider,
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return new URL(((await response.json()) as { url: string }).url);
}
async function login(
  f: Fixture,
  browser: Browser,
  provider: Provider,
  options: GrantOptions = {},
  link = false,
) {
  const authorization = await start(browser, provider, link);
  const callback = f.provider.authorize(provider, authorization, options);
  return { authorization, callback, response: await browser.follow(callback) };
}
async function session(browser: Browser) {
  return (await (await browser.get('/api/auth/get-session')).json()) as {
    user: { id: string; email: string | null };
    session: { id: string };
  } | null;
}

for (const provider of providers)
  test(`Better Auth OAuth: ${provider} login, safe token storage and callback replay`, async ({
    onTestFinished,
  }) => {
    const f = await fixture();
    onTestFinished(() => f.close());
    const browser = await f.browser();
    const { response, callback, authorization } = await login(
      f,
      browser,
      provider,
    );
    expect(response.status, await response.clone().text()).toBe(302);
    expect(response.headers.get('location')).toBe(origin + '/');
    expect((await session(browser))?.user.email).toBe('oauth@example.test');
    if (
      provider === 'google' ||
      provider === 'github' ||
      provider === 'microsoft'
    )
      expect(authorization.searchParams.get('code_challenge_method')).toBe(
        'S256',
      );
    if (
      provider === 'google' ||
      provider === 'apple' ||
      provider === 'microsoft'
    )
      expect(authorization.searchParams.get('nonce')).toBeTruthy();
    expect((await browser.follow(callback)).headers.get('location')).toContain(
      'error=oauth_failed',
    );
    const rows = await queryDatabase(
      f.database.url,
      'SELECT "providerId", "accessToken", "refreshToken", "idToken" FROM account',
    );
    expect(rows).toEqual([
      {
        providerId: provider,
        accessToken: null,
        refreshToken: null,
        idToken: null,
      },
    ]);
    expect(f.destinations.length).toBeGreaterThan(0);
  });

for (const provider of ['google', 'apple', 'microsoft'] as const)
  test(`Better Auth OAuth: ${provider} rejects invalid signed claims`, async ({
    onTestFinished,
  }) => {
    const f = await fixture();
    onTestFinished(() => f.close());
    for (const options of [
      { badSignature: true },
      { verified: false },
      { missingIdToken: true },
      { claims: { aud: 'wrong-client' } },
      { claims: { iss: 'https://attacker.test' } },
      { claims: { exp: 1 } },
      { claims: { nonce: 'wrong' } },
    ] satisfies GrantOptions[]) {
      const browser = await f.browser();
      const { response } = await login(f, browser, provider, options);
      expect(response.headers.get('location')).toContain('error=oauth_failed');
      expect(await session(browser)).toBeNull();
    }
  });

for (const provider of ['google', 'apple', 'microsoft'] as const)
  test(`Better Auth OAuth: ${provider} rejects ID tokens whose header names an algorithm other than RS256`, async ({
    onTestFinished,
  }) => {
    const f = await fixture();
    onTestFinished(() => f.close());
    for (const algorithm of ['HS256', 'none', 'PS256', 'RS512'] as const) {
      const browser = await f.browser();
      const { response } = await login(f, browser, provider, { algorithm });
      expect(response.headers.get('location'), algorithm).toContain(
        'error=oauth_failed',
      );
      expect(await session(browser), algorithm).toBeNull();
    }
    // The same token under RS256 still signs in: only the algorithm changed.
    const browser = await f.browser();
    await login(f, browser, provider);
    expect((await session(browser))?.user.email).toBe('oauth@example.test');
  });

test('Better Auth OAuth: Apple form_post relay, wrong browser, mismatched provider and expired state', async ({
  onTestFinished,
}) => {
  const f = await fixture();
  onTestFinished(() => f.close());
  const browser = await f.browser(),
    stranger = await f.browser();
  const authorization = await start(browser, 'apple');
  const callback = f.provider.authorize('apple', authorization);
  const relay = await f.request('/api/auth/callback/apple', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: callback.searchParams,
  });
  expect(relay.headers.get('referrer-policy')).toBe('no-referrer');
  expect(relay.headers.get('cache-control')).toBe('no-store');
  expect(relay.headers.get('content-security-policy')).toContain(
    "frame-ancestors 'none'",
  );
  const relayed = new URL(relay.headers.get('location')!);
  expect(relayed.origin + relayed.pathname).toBe(
    callback.origin + callback.pathname,
  );
  expect(Object.fromEntries(relayed.searchParams)).toEqual(
    Object.fromEntries(callback.searchParams),
  );
  expect((await stranger.follow(callback)).headers.get('location')).toContain(
    'error=oauth_failed',
  );
  const wrong = new URL(callback);
  wrong.pathname = '/api/auth/callback/google';
  expect((await browser.follow(wrong)).headers.get('location')).toContain(
    'error=oauth_failed',
  );
  expect((await browser.follow(callback)).headers.get('location')).toBe(
    origin + '/',
  );
  const another = await f.browser();
  const pending = f.provider.authorize(
    'google',
    await start(another, 'google'),
  );
  f.time.advanceMilliseconds(600_000);
  expect((await another.follow(pending)).headers.get('location')).toContain(
    'error=oauth_failed',
  );
});

test("Better Auth OAuth: callbacks refuse every method but GET and Apple's form-encoded POST", async ({
  onTestFinished,
}) => {
  const f = await fixture();
  onTestFinished(() => f.close());
  const form = { 'content-type': 'application/x-www-form-urlencoded' };
  const json = { 'content-type': 'application/json' };
  for (const [provider, method, headers] of [
    ['google', 'POST', form],
    ['github', 'POST', json],
    ['facebook', 'POST', form],
    ['microsoft', 'POST', form],
    ['google', 'PUT', form],
    ['apple', 'POST', json],
    ['apple', 'POST', { 'content-type': 'text/plain' }],
    ['apple', 'PUT', form],
    ['apple', 'DELETE', form],
  ] as const) {
    const response = await f.request(`/api/auth/callback/${provider}`, {
      method,
      headers,
      body: 'code=attacker&state=attacker',
    });
    expect(response.status, `${method} ${provider}`).toBe(405);
  }
  expect(f.destinations).toEqual([]);
});

test('Better Auth OAuth: email collision requires explicit linking; linking binds to live session', async ({
  onTestFinished,
}) => {
  const f = await fixture();
  onTestFinished(() => f.close());
  const browser = await f.browser();
  await browser.post('email-otp/send-verification-otp', {
    email: 'oauth@example.test',
    type: 'sign-in',
  });
  const otp = (await f.email.next()).text.match(/\b\d{8}\b/)![0];
  expect(
    (
      await browser.post('sign-in/email-otp', {
        email: 'oauth@example.test',
        otp,
      })
    ).status,
  ).toBe(200);
  const userId = (await session(browser))!.user.id;
  const other = await f.browser();
  expect(
    (await login(f, other, 'google')).response.headers.get('location'),
  ).toContain('error=oauth_failed');
  expect(await session(other)).toBeNull();
  expect(
    (await login(f, browser, 'google', {}, true)).response.headers.get(
      'location',
    ),
  ).toBe(origin + '/');
  expect(
    (await login(f, other, 'google')).response.headers.get('location'),
  ).toBe(origin + '/');
  expect((await session(other))!.user.id).toBe(userId);
  // Explicit linking also supports Apple's relay address, which differs from the account email.
  expect(
    (
      await login(
        f,
        browser,
        'apple',
        { email: 'relay@privaterelay.appleid.com' },
        true,
      )
    ).response.headers.get('location'),
  ).toBe(origin + '/');
  const callback = f.provider.authorize(
    'github',
    await start(browser, 'github', true),
  );
  await browser.post('sign-out', {});
  expect((await browser.follow(callback)).headers.get('location')).toContain(
    'error=oauth_failed',
  );
  const accounts = await queryDatabase(
    f.database.url,
    'SELECT "providerId" FROM account ORDER BY "providerId"',
  );
  expect(accounts).toEqual([{ providerId: 'apple' }, { providerId: 'google' }]);
});

for (const policy of ['single', 'multiple'] as const)
  test(`Better Auth OAuth: concurrent ${policy} device logins`, async ({
    onTestFinished,
  }) => {
    const f = await fixture(policy);
    onTestFinished(() => f.close());
    const initial = await f.browser();
    await login(f, initial, 'google');
    const browsers = await Promise.all([f.browser(), f.browser()]);
    const pending = await Promise.all(
      browsers.map(async (browser) =>
        f.provider.authorize('google', await start(browser, 'google')),
      ),
    );
    const responses = await Promise.all(
      browsers.map((browser, i) => browser.follow(pending[i]!)),
    );
    expect(responses.map((r) => r.headers.get('location'))).toEqual([
      origin + '/',
      origin + '/',
    ]);
    const sessions = await Promise.all([initial, ...browsers].map(session));
    expect(sessions.filter(Boolean)).toHaveLength(policy === 'single' ? 1 : 3);
  });

test('Better Auth OAuth: concurrent callbacks exchange once and errors contain no provider details', async ({
  onTestFinished,
}) => {
  const f = await fixture();
  onTestFinished(() => f.close());
  const browser = await f.browser();
  const callback = f.provider.authorize(
    'google',
    await start(browser, 'google'),
  );
  const cookie = browser.cookie();
  const responses = await Promise.all(
    Array.from({ length: 6 }, () =>
      f.request(callback.pathname + callback.search, { headers: { cookie } }),
    ),
  );
  expect(
    responses.filter(
      (response) => response.headers.get('location') === origin + '/',
    ),
  ).toHaveLength(1);
  expect(
    f.destinations.filter(
      (url) => url === 'https://oauth2.googleapis.com/token',
    ),
  ).toHaveLength(1);
  const other = await f.browser();
  const failed = await login(f, other, 'google', { tokenFailure: true });
  expect(failed.response.headers.get('location')).toBe(
    origin + '/?error=oauth_failed',
  );
  expect(await failed.response.text()).not.toContain('synthetic-secret');
  const cancelled = f.provider.authorize(
    'google',
    await start(other, 'google'),
  );
  cancelled.searchParams.set('error', 'access_denied');
  cancelled.searchParams.set(
    'error_description',
    'synthetic-secret-never-render-this',
  );
  expect((await other.follow(cancelled)).headers.get('location')).toBe(
    origin + '/?error=oauth_failed',
  );
});

test('Better Auth OAuth: missing/unverified email is rejected and provider identities cannot be stolen by linking', async ({
  onTestFinished,
}) => {
  const f = await fixture();
  onTestFinished(() => f.close());
  for (const [provider, options] of [
    ['github', { verified: false }],
    ['facebook', { email: '' }],
  ] as const) {
    const browser = await f.browser();
    expect(
      (await login(f, browser, provider, options)).response.headers.get(
        'location',
      ),
    ).toContain('error=oauth_failed');
    expect(await session(browser)).toBeNull();
  }
  const owner = await f.browser();
  await login(f, owner, 'google');
  const other = await f.browser();
  await login(f, other, 'github', { email: 'other@example.test' });
  expect(
    (await login(f, other, 'google', {}, true)).response.headers.get(
      'location',
    ),
  ).toContain('error=oauth_failed');
  expect((await session(other))!.user.email).toBe('other@example.test');
  f.time.advanceMilliseconds(600_000);
  expect((await owner.post('link-social', { provider: 'apple' })).status).toBe(
    401,
  );
});

test('Better Auth OAuth: caller cannot override callback origin or use direct provider tokens', async ({
  onTestFinished,
}) => {
  const f = await fixture();
  onTestFinished(() => f.close());
  const browser = await f.browser();
  expect(
    (
      await browser.post('sign-in/social', {
        provider: 'google',
        idToken: { token: 'untrusted' },
      })
    ).status,
  ).toBe(400);
  const result = await browser.post('sign-in/social', {
    provider: 'google',
    callbackURL: 'https://attacker.test/',
    additionalData: { pgstencilProvider: 'apple' },
  });
  expect(result.status).toBe(200);
  const authorization = new URL(((await result.json()) as { url: string }).url);
  const callback = f.provider.authorize('google', authorization);
  expect((await browser.follow(callback)).headers.get('location')).toBe(
    origin + '/',
  );
});

test('Better Auth OAuth: parallel applications reproduce cookies and session timestamps', async ({
  onTestFinished,
}) => {
  const a = await fixture(),
    b = await fixture();
  onTestFinished(() => a.close());
  onTestFinished(() => b.close());
  const browsers = await Promise.all([a.browser(), b.browser()]);
  const results = await Promise.all([
    login(a, browsers[0]!, 'google'),
    login(b, browsers[1]!, 'google'),
  ]);
  expect(results[0]!.authorization.href).toBe(results[1]!.authorization.href);
  expect(results[0]!.response.headers.getSetCookie()).toEqual(
    results[1]!.response.headers.getSetCookie(),
  );
  const rows = await Promise.all(
    [a, b].map((f) =>
      queryDatabase(f.database.url, 'SELECT * FROM session ORDER BY id'),
    ),
  );
  expect(rows[0]).toEqual(rows[1]);
});

async function emailLogin(f: Fixture, browser: Browser, email: string) {
  expect(
    (
      await browser.post('email-otp/send-verification-otp', {
        email,
        type: 'sign-in',
      })
    ).status,
  ).toBe(200);
  const otp = (await f.email.next()).text.match(/\b\d{8}\b/)![0];
  expect((await browser.post('sign-in/email-otp', { email, otp })).status).toBe(
    200,
  );
  return (await session(browser))!.user.id;
}

for (const oauthFirst of [false, true])
  test(`Trusted Facebook email: ${oauthFirst ? 'OAuth then email' : 'email then OAuth'} shares an account without an extra code`, async ({
    onTestFinished,
  }) => {
    const f = await fixture('single', 'same-email', {
      trustedEmailProviders: ['facebook', 'google'],
    });
    onTestFinished(() => f.close());
    const email = 'player@example.test';
    const emailBrowser = await f.browser(),
      facebook = await f.browser();
    let id: string;
    if (oauthFirst) {
      expect(
        (await login(f, facebook, 'facebook', { email })).response.headers.get(
          'location',
        ),
      ).toBe(origin + '/');
      id = (await session(facebook))!.user.id;
      expect(await emailLogin(f, emailBrowser, email)).toBe(id);
      expect(await session(facebook)).toBeNull();
    } else {
      id = await emailLogin(f, emailBrowser, email);
      expect(
        (await login(f, facebook, 'facebook', { email })).response.headers.get(
          'location',
        ),
      ).toBe(origin + '/');
      expect((await session(facebook))!.user.id).toBe(id);
      expect(await session(emailBrowser)).toBeNull();
    }
    // A third method can join directly, including a Google account with a third-party email.
    const google = await f.browser();
    expect(
      (await login(f, google, 'google', { email })).response.headers.get(
        'location',
      ),
    ).toBe(origin + '/');
    expect((await session(google))!.user.id).toBe(id);
    expect(await session(facebook)).toBeNull();
    expect(await session(emailBrowser)).toBeNull();
    expect(
      await queryDatabase(f.database.url, 'SELECT id FROM "user"'),
    ).toEqual([{ id }]);
  });

for (const provider of providers)
  test(`Optional email: ${provider} signs in by stable identity without a mailbox`, async ({
    onTestFinished,
  }) => {
    const f = await fixture('single', 'same-email', {
      allowMissingEmail: true,
      trustedEmailProviders: [...providers],
    });
    onTestFinished(() => f.close());
    const first = await f.browser(),
      second = await f.browser();
    expect(
      (
        await login(f, first, provider, { email: '', githubEmails: [] })
      ).response.headers.get('location'),
    ).toBe(origin + '/');
    const user = (await session(first))!.user;
    expect(user.email).toBeNull();
    expect(
      (
        await login(f, second, provider, { email: '', githubEmails: [] })
      ).response.headers.get('location'),
    ).toBe(origin + '/');
    expect((await session(second))!.user).toMatchObject(user);
    expect(await session(first)).toBeNull();
    const other = await f.browser();
    await login(f, other, provider, {
      subject:
        provider === 'microsoft'
          ? '22222222-2222-4222-8222-222222222222'
          : '987654321',
      email: '',
      githubEmails: [],
    });
    expect((await session(other))!.user.id).not.toBe(user.id);
    expect((await session(second))!.user.id).toBe(user.id);
    const rows = await queryDatabase(
      f.database.url,
      'SELECT email, "emailVerified" FROM "user"',
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.emailVerified === false)).toBe(true);
    const internalEmail = String(rows[0]!.email);
    for (const path of ['email-otp/send-verification-otp', 'sign-in/email-otp'])
      expect(
        (
          await other.post(path, {
            email: internalEmail,
            type: 'sign-in',
            otp: '12345678',
          })
        ).status,
      ).toBe(400);
    // A provider must not supply somebody else's internal address as its email.
    const attacker = await f.browser();
    expect(
      (
        await login(f, attacker, 'facebook', {
          subject: 'attacker',
          email: internalEmail,
        })
      ).response.headers.get('location'),
    ).toContain('error=oauth_failed');
    expect(await session(attacker)).toBeNull();
    expect(f.email.all()).toEqual([]);
    // A returning subject owns its original account, even when a newly supplied
    // email belongs to another existing account. Never silently move purchases.
    const emailOwner = await f.browser();
    const emailId = await emailLogin(f, emailOwner, 'later@example.test');
    await login(f, second, provider, { email: 'later@example.test' });
    expect((await session(second))!.user).toMatchObject(user);
    expect((await session(emailOwner))!.user.id).toBe(emailId);
    expect(emailId).not.toBe(user.id);
  });

test('Optional email: losing email permission preserves an existing account and its real email', async ({
  onTestFinished,
}) => {
  const f = await fixture('single', 'same-email', {
    allowMissingEmail: true,
    trustedEmailProviders: ['facebook'],
  });
  onTestFinished(() => f.close());
  const first = await f.browser(),
    returning = await f.browser();
  await login(f, first, 'facebook');
  const user = (await session(first))!.user;
  await login(f, returning, 'facebook', { email: '' });
  expect((await session(returning))!.user).toEqual(user);
  expect(await session(first)).toBeNull();
});

test('Optional email never accepts a supplied but unverified email or invalid OIDC identity', async ({
  onTestFinished,
}) => {
  const f = await fixture('single', 'same-email', {
    allowMissingEmail: true,
    trustedEmailProviders: [...providers],
  });
  onTestFinished(() => f.close());
  for (const options of [
    { verified: false },
    { email: 'sub@a.identity.pgstencil.invalid' },
    { email: 'SUB@A.B.IDENTITY.PGSTENCIL.INVALID' },
    { email: 'dotted@identity.pgstencil.invalid.' },
    { email: '', badSignature: true },
    { email: '', claims: { nonce: 'wrong' } },
    {
      email: identityEmail(
        'google',
        allOAuthCredentials.google!.clientId,
        'google-subject',
      ),
    },
  ]) {
    const browser = await f.browser();
    expect(
      (await login(f, browser, 'google', options)).response.headers.get(
        'location',
      ),
    ).toContain('error=oauth_failed');
    expect(await session(browser)).toBeNull();
  }
});

for (const oauthFirst of [false, true])
  test(`Same-email linking: ${oauthFirst ? 'Google then email' : 'email then Google'} shares one account and revokes the old session`, async ({
    onTestFinished,
  }) => {
    const f = await fixture('single', 'same-email');
    onTestFinished(() => f.close());
    const email = 'player@gmail.com';
    const emailBrowser = await f.browser(),
      googleBrowser = await f.browser();
    let id: string;
    if (oauthFirst) {
      const result = await login(f, googleBrowser, 'google', { email });
      expect(result.response.headers.get('location')).toBe(origin + '/');
      expect(result.authorization.searchParams.get('prompt')).toBe(
        'select_account',
      );
      id = (await session(googleBrowser))!.user.id;
      expect(await emailLogin(f, emailBrowser, email)).toBe(id);
      expect(await session(googleBrowser)).toBeNull();
    } else {
      id = await emailLogin(f, emailBrowser, email);
      expect(
        (
          await login(f, googleBrowser, 'google', { email })
        ).response.headers.get('location'),
      ).toBe(origin + '/');
      expect((await session(googleBrowser))!.user.id).toBe(id);
      expect(await session(emailBrowser)).toBeNull();
    }
    expect(
      await queryDatabase(f.database.url, 'SELECT id, email FROM "user"'),
    ).toEqual([{ id, email }]);
    expect(
      (await emailBrowser.post('link-social', { provider: 'google' })).status,
    ).toBe(404);
  });

test('Same-email linking: Workspace proof is authoritative; a different email and Apple relay remain separate accounts', async ({
  onTestFinished,
}) => {
  const f = await fixture('multiple', 'same-email');
  onTestFinished(() => f.close());
  const emailBrowser = await f.browser(),
    google = await f.browser(),
    apple = await f.browser();
  const id = await emailLogin(f, emailBrowser, 'owner@example.test');
  await login(f, google, 'google', {
    email: 'owner@example.test',
    claims: { hd: 'example.test' },
  });
  expect((await session(google))!.user.id).toBe(id);
  await login(f, apple, 'apple', { email: 'relay@privaterelay.appleid.com' });
  expect((await session(apple))!.user.id).not.toBe(id);
  // Aliases and forwarding do not establish an email match.
  const alias = await f.browser();
  await login(f, alias, 'google', {
    subject: 'other-google',
    email: 'alias@example.test',
    claims: { hd: 'example.test' },
  });
  expect((await session(alias))!.user.id).not.toBe(id);
});

for (const provider of ['google', 'facebook', 'github'] as const)
  test(`Same-email linking: ${provider} requires a fresh email session for non-authoritative email`, async ({
    onTestFinished,
  }) => {
    const f = await fixture('single', 'same-email');
    onTestFinished(() => f.close());
    const browser = await f.browser();
    const first = await login(f, browser, provider);
    expect(first.response.headers.get('location')).toBe(
      origin + '/?error=email_verification_required&provider=' + provider,
    );
    expect(await session(browser)).toBeNull();
    expect(
      await queryDatabase(f.database.url, 'SELECT id FROM "user"'),
    ).toEqual([]);
    const id = await emailLogin(f, browser, 'oauth@example.test');
    const result = await login(f, browser, provider);
    expect(result.response.headers.get('location')).toBe(origin + '/');
    expect((await session(browser))!.user.id).toBe(id);
    const other = await f.browser();
    // Once linked, the stable provider identity is sufficient, without another code.
    expect(
      (await login(f, other, provider)).response.headers.get('location'),
    ).toBe(origin + '/');
    expect((await session(other))!.user.id).toBe(id);
    expect(await session(browser)).toBeNull();
  });

test('Same-email linking: wrong-email, OAuth-only, expired and revoked sessions cannot supply mailbox proof', async ({
  onTestFinished,
}) => {
  const f = await fixture('single', 'same-email');
  onTestFinished(() => f.close());
  const browser = await f.browser();
  await emailLogin(f, browser, 'different@example.test');
  expect(
    (await login(f, browser, 'google')).response.headers.get('location'),
  ).toContain('error=email_verification_required');
  await browser.post('sign-out', {});
  f.time.advanceMilliseconds(11_000);
  await login(f, browser, 'apple');
  expect(
    (await login(f, browser, 'google')).response.headers.get('location'),
  ).toContain('error=email_verification_required');
  await emailLogin(f, browser, 'oauth@example.test');
  const pending = f.provider.authorize(
    'google',
    await start(browser, 'google'),
  );
  await browser.post('sign-out', {});
  expect((await browser.follow(pending)).headers.get('location')).toContain(
    'error=email_verification_required',
  );
  f.time.advanceMilliseconds(60_000);
  await emailLogin(f, browser, 'oauth@example.test');
  f.time.advanceMilliseconds(600_000);
  expect(
    (await login(f, browser, 'google')).response.headers.get('location'),
  ).toContain('error=email_verification_required');
  expect(
    await queryDatabase(f.database.url, 'SELECT "providerId" FROM account'),
  ).toEqual([{ providerId: 'apple' }]);
});

test('Last login method remembers only successful sign-ins and survives logout', async ({
  onTestFinished,
}) => {
  const f = await fixture('multiple', 'same-email', {
    rememberLoginMethod: true,
  });
  onTestFinished(() => f.close());
  const browser = await f.browser();
  const cookieName = '__Host-pgstencil.last_login_method';
  expect(browser.jar.get(cookieName)).toBeUndefined();
  await start(browser, 'apple');
  expect(browser.jar.get(cookieName)).toBeUndefined();
  await login(f, browser, 'apple', { badSignature: true });
  expect(browser.jar.get(cookieName)).toBeUndefined();
  const result = await login(f, browser, 'apple');
  expect(browser.jar.get(cookieName)).toBe('apple');
  const hint = result.response.headers
    .getSetCookie()
    .find((value) => value.startsWith(cookieName + '='))!;
  expect(hint).toContain('Max-Age=2592000');
  expect(hint).toContain('Secure');
  expect(hint).toContain('SameSite=Lax');
  expect(hint).not.toContain('HttpOnly');
  await browser.post('sign-out', {});
  expect(await session(browser)).toBeNull();
  expect(browser.jar.get(cookieName)).toBe('apple');
  await browser.post('sign-in/email-otp', {
    email: 'hint@example.test',
    otp: '00000000',
  });
  expect(browser.jar.get(cookieName)).toBe('apple');
  await emailLogin(f, browser, 'hint@example.test');
  expect(browser.jar.get(cookieName)).toBe('email');
  f.time.advanceMilliseconds(11_000);
  await login(f, browser, 'google', { badSignature: true });
  expect(browser.jar.get(cookieName)).toBe('email');
  // Remembering another browser's method never authenticates this browser.
  const other = await f.browser();
  other.jar.set(cookieName, 'apple');
  expect(await session(other)).toBeNull();
});

test('Auth hooks see each sign-up and login after it commits, and never a link or a failure', async ({
  onTestFinished,
}) => {
  const seen: string[] = [];
  const pending: Promise<void>[] = [];
  let databaseUrl = '';
  const sessions = async () =>
    (
      await queryDatabase<{ n: number }>(
        databaseUrl,
        'SELECT count(*)::int AS n FROM session',
      )
    )[0]!.n;
  const f = await fixture('multiple', 'explicit', {
    hooks: {
      userCreated: (...args: unknown[]) => {
        seen.push(`created${args.length ? JSON.stringify(args) : ''}`);
      },
      // Another connection counts the row, so the hook runs after commit.
      login: (login) => {
        const facts = JSON.stringify(login);
        pending.push(
          sessions().then((n) => void seen.push(`login ${facts} ${n}`)),
        );
      },
      onError: (error) => seen.push(`error ${String(error)}`),
    },
  });
  databaseUrl = f.database.url;
  onTestFinished(() => f.close());
  const settled = async () => {
    await Promise.all(pending.splice(0));
    return seen.splice(0);
  };
  const browser = await f.browser();
  await emailLogin(f, browser, 'oauth@example.test');
  expect(await settled()).toEqual(['created', 'login {"method":"email"} 1']);
  await login(f, browser, 'google', {}, true);
  expect(await settled()).toEqual([]);
  const other = await f.browser();
  await login(f, other, 'google');
  expect(await settled()).toEqual(['login {"method":"google"} 2']);
  await login(f, other, 'apple', { badSignature: true });
  expect(await settled()).toEqual([]);
  await login(f, await f.browser(), 'github', {
    email: 'second@example.test',
  });
  expect(await settled()).toEqual(['created', 'login {"method":"github"} 3']);
});

test('A hook that throws, rejects or never settles leaves sign-in working', async ({
  onTestFinished,
}) => {
  const records: DiagnosticRecord[] = [];
  const secret = 'hook-failure private@example.test';
  const failing = await fixture('multiple', 'explicit', {
    diagnostics: { sink: (record) => records.push(record) },
    hooks: {
      userCreated: () => {
        throw new Error(secret);
      },
      login: async () => {
        throw new Error(secret);
      },
    },
  });
  onTestFinished(() => failing.close());
  const browser = await failing.browser();
  await emailLogin(failing, browser, 'oauth@example.test');
  const result = await login(failing, browser, 'google', {}, true);
  expect(result.response.headers.get('location')).toBe(origin + '/');
  await new Promise((done) => setTimeout(done, 10));
  expect(
    records.filter((record) => record.event === 'auth.hook.failed'),
  ).toHaveLength(2);
  expect(JSON.stringify(records)).not.toContain('private@example.test');

  const handled: unknown[] = [];
  const kept: Promise<unknown>[] = [];
  const hanging = await fixture('multiple', 'explicit', {
    waitUntil: (promise) => kept.push(promise),
    hooks: {
      userCreated: () => new Promise(() => {}),
      login: () => new Promise(() => {}),
      onError: (error) => {
        handled.push(error);
        throw error;
      },
    },
  });
  onTestFinished(() => hanging.close());
  const other = await hanging.browser();
  expect(
    (await login(hanging, other, 'google')).response.headers.get('location'),
  ).toBe(origin + '/');
  expect((await session(other))?.user.email).toBe('oauth@example.test');
  expect(
    await emailLogin(hanging, await hanging.browser(), 'hang@example.test'),
  ).toBeTruthy();
  expect(handled).toEqual([]);
  // Two sign-ups and two logins, each still pending, handed to the host to keep alive.
  expect(kept).toHaveLength(4);
});

for (const oauthFirst of [false, true])
  test(`Microsoft verified email: ${oauthFirst ? 'OAuth first' : 'email first'} shares an account`, async ({
    onTestFinished,
  }) => {
    const f = await fixture('single', 'same-email', {
      trustedEmailProviders: ['microsoft'],
      rememberLoginMethod: true,
    });
    onTestFinished(() => f.close());
    const microsoft = await f.browser(),
      emailBrowser = await f.browser();
    const email = 'player@example.test';
    let emailId: string | undefined;
    if (!oauthFirst) emailId = await emailLogin(f, emailBrowser, email);
    const result = await login(f, microsoft, 'microsoft', { email });
    expect(result.response.headers.get('location')).toBe(origin + '/');
    expect(result.authorization.searchParams.get('prompt')).toBe(
      'select_account',
    );
    expect(result.authorization.searchParams.get('scope')).toBe(
      'openid profile email',
    );
    expect(microsoft.jar.get('__Host-pgstencil.last_login_method')).toBe(
      'microsoft',
    );
    const id = (await session(microsoft))!.user.id;
    if (oauthFirst) {
      emailId = await emailLogin(f, emailBrowser, email);
      expect(await session(microsoft)).toBeNull();
    } else expect(await session(emailBrowser)).toBeNull();
    expect(emailId).toBe(id);
    expect(
      await queryDatabase(f.database.url, 'SELECT id FROM "user"'),
    ).toEqual([{ id }]);
  });

test('Microsoft xms_edov verifies an email in every encoding Microsoft sends, and no other value does', async ({
  onTestFinished,
}) => {
  const f = await fixture('single', 'same-email', {
    trustedEmailProviders: ['microsoft'],
    allowMissingEmail: true,
  });
  onTestFinished(() => f.close());
  const email = 'player@example.test';
  for (const [xms_edov, expected] of [
    [true, email],
    [1, email],
    ['1', email],
    ['true', email],
    [false, null],
    [0, null],
    ['0', null],
    ['false', null],
    ['', null],
    [null, null],
    [['1'], null],
  ]) {
    const browser = await f.browser();
    await login(f, browser, 'microsoft', {
      email,
      // A new person each time: a returning one keeps the first email.
      subject: crypto.randomUUID(),
      claims: { xms_edov },
    });
    expect((await session(browser))!.user.email, JSON.stringify(xms_edov)).toBe(
      expected,
    );
  }
});

test('Microsoft tenant identity and unverified email cannot capture another account', async ({
  onTestFinished,
}) => {
  const f = await fixture('single', 'same-email', {
    trustedEmailProviders: ['microsoft'],
    allowMissingEmail: true,
  });
  onTestFinished(() => f.close());
  const owner = await f.browser();
  const email = 'owner@example.test';
  const ownerId = await emailLogin(f, owner, email);
  const microsoft = await f.browser();
  await login(f, microsoft, 'microsoft', {
    email,
    verified: false,
    claims: { preferred_username: email },
  });
  const user = (await session(microsoft))!.user;
  expect(user.email).toBeNull();
  expect(user.id).not.toBe(ownerId);
  expect((await session(owner))!.user.id).toBe(ownerId);
  const workTenant = '33333333-3333-4333-8333-333333333333';
  const work = await f.browser();
  await login(f, work, 'microsoft', {
    email,
    verified: false,
    claims: {
      tid: workTenant,
      iss: `https://login.microsoftonline.com/${workTenant}/v2.0`,
    },
  });
  expect((await session(work))!.user.id).not.toBe(user.id);
  // Stable tenant/object identity, not the token's mutable display/email data.
  const returning = await f.browser();
  await login(f, returning, 'microsoft', {
    email: '',
    claims: { sub: 'another-pairwise-value' },
  });
  expect((await session(returning))!.user).toMatchObject(user);
  expect(await session(microsoft)).toBeNull();
  for (const claims of [
    { tid: null },
    { tid: workTenant },
    { oid: null },
    { oid: 'invalid' },
  ]) {
    const browser = await f.browser();
    expect(
      (await login(f, browser, 'microsoft', { claims })).response.headers.get(
        'location',
      ),
    ).toContain('error=oauth_failed');
    expect(await session(browser)).toBeNull();
  }
});

test('auth diagnostics identify Microsoft token failures without recording credentials or identity', async ({
  onTestFinished,
}) => {
  const records: DiagnosticRecord[] = [];
  let counter = 0;
  const f = await fixture('multiple', 'same-email', {
    allowMissingEmail: true,
    trustedEmailProviders: ['microsoft'],
    diagnostics: {
      sink: (entry) => records.push(entry),
      requestId: () =>
        `11111111-1111-4111-8111-${String(++counter).padStart(12, '0')}`,
    },
  });
  onTestFinished(() => f.close());
  const browser = await f.browser();
  const attempt = await login(f, browser, 'microsoft', {
    email: 'private-person@example.test',
    claims: { nonce: 'private-wrong-nonce' },
  });
  expect(attempt.response.headers.get('location')).toContain(
    'error=oauth_failed',
  );
  const requestId = attempt.response.headers.get('x-request-id');
  expect(attempt.response.headers.get('location')).toContain(
    `request_id=${requestId}`,
  );
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: 'auth.oauth.stage',
        provider: 'microsoft',
        stage: 'token_exchange',
        requestId,
      }),
      expect.objectContaining({
        event: 'auth.oauth.failed',
        provider: 'microsoft',
        stage: 'id_token',
        reason: 'id_token_rejected',
        nonceMatches: false,
        algorithmMatches: true,
        audienceMatches: true,
        requestId,
      }),
    ]),
  );
  expect(await session(browser)).toBeNull();
  const next = await f.browser();
  await login(f, next, 'microsoft', { email: 'private-person@example.test' });
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event: 'auth.login.succeeded',
        provider: 'microsoft',
      }),
    ]),
  );
  const serialized = JSON.stringify(records);
  for (const forbidden of [
    'private-person',
    'private-wrong-nonce',
    'clientSecret',
    'session_token',
    'accessToken',
    'idToken',
    'cookie',
    'better-auth-local-oauth-secret',
  ])
    expect(serialized).not.toContain(forbidden);
  await next.post('email-otp/send-verification-otp', {
    email: 'private-email@example.test',
    type: 'sign-in',
  });
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: 'email.delivery.succeeded' }),
    ]),
  );
  const before = records.length;
  const rejected = await next.post('sign-in/email-otp', {
    email: 'private-email@example.test',
    otp: '00000000',
  });
  expect(rejected.status).toBeGreaterThanOrEqual(400);
  const rejectionLogs = records.slice(before);
  expect(rejectionLogs.some((r) => r.event === 'auth.rejected')).toBe(true);
  expect(rejectionLogs.some((r) => r.event === 'request.failed')).toBe(false);
  expect(JSON.stringify(records)).not.toContain('private-email');
});
