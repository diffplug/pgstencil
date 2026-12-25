import {
  diagnostic,
  diagnosticError,
  observeRequest,
  requestOperation,
  type DiagnosticOptions,
} from 'pgstencil/diagnostics';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { getSessionFromCtx, isAPIError } from 'better-auth/api';
import { lastLoginMethod } from 'better-auth/plugins';
import { emailOTP } from 'better-auth/plugins/email-otp';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { connectDatabase } from 'pgstencil/postgres';
import { escapeHtml, type EmailMessage, type EmailSender } from 'pgstencil';
import {
  clientIpHeader,
  keyed,
  protectAuth,
  publicAuthResponse,
  rateLimitStorage,
} from './better-auth-security.ts';
import {
  providers,
  socialProviders,
  verifiedOidc,
  oauthRequest,
  type OAuthSettings,
  type Provider,
} from './better-auth-oauth.ts';

import {
  identityEmail,
  isIdentityEmail,
  providerSubject,
  signInSender,
} from './better-auth-email.ts';

/** How a login proved identity: an email code, or a provider's ID. */
export type LoginMethod = 'email' | Provider;

/**
 * Application callbacks for counting sign-ups and logins. Each runs after its
 * write commits and is never awaited: a hook that throws, rejects or hangs
 * cannot fail or delay authentication. None receives an identifier.
 */
export interface AuthHooks {
  /** A new user's row committed. */
  userCreated?: () => void | Promise<void>;
  /** A login's session committed: an email code or a provider sign-in, never linking a provider. */
  login?: (login: { method: LoginMethod }) => void | Promise<void>;
  /** Receives whatever a hook throws or rejects with; by default an `auth.hook.failed` diagnostic records it. */
  onError?: (error: unknown) => void;
}

/** What a sign-in email renderer receives for one email code. */
export interface SignInEmailInput {
  /** The requested recipient. The message must be addressed to exactly this address. */
  email: string;
  /** The one-time sign-in code. */
  otp: string;
  /** Minutes until the code expires. */
  expiresInMinutes: number;
  /** `AuthOptions.appName`, when set. Escape it with `escapeHtml` before placing it in HTML. */
  appName?: string;
  /**
   * The resolved sender: `emailFrom` trimmed, or `signin@<hostname of origin>`
   * (`signin@[<IPv4>]` or `signin@[IPv6:<address>]` for an IP origin).
   */
  from: string;
}

/**
 * The sign-in email pgstencil sends when no `renderEmail` is configured: sent
 * from `input.from` to `input.email`, with `appName` in the subject only. A
 * custom renderer can call it and adjust the result.
 */
export function defaultSignInEmail(input: SignInEmailInput): EmailMessage {
  return {
    from: input.from,
    to: [input.email],
    subject: input.appName
      ? `Your ${input.appName} sign-in code`
      : 'Your sign-in code',
    text: `Your sign-in code is ${input.otp}. It expires in ${input.expiresInMinutes} minutes.`,
    html: `<p>Your sign-in code is <strong>${escapeHtml(input.otp)}</strong>.</p><p>It expires in ${escapeHtml(input.expiresInMinutes)} minutes.</p>`,
  };
}

const otpExpiresInSeconds = 600;

/** A rendered message reaches exactly the address that requested the code, or nobody. */
function addressedOnlyTo(message: EmailMessage, email: string) {
  return (
    !!message &&
    typeof message === 'object' &&
    Array.isArray(message.to) &&
    message.to.length === 1 &&
    message.to[0] === email &&
    !message.cc?.length &&
    !message.bcc?.length
  );
}

async function sendSignInEmail(
  options: AuthOptions,
  email: string,
  otp: string,
) {
  let message: EmailMessage;
  try {
    const input: SignInEmailInput = {
      email,
      otp,
      expiresInMinutes: otpExpiresInSeconds / 60,
      ...(options.appName ? { appName: options.appName } : {}),
      from: signInSender(options.emailFrom, options.origin),
    };
    message = await (options.renderEmail ?? defaultSignInEmail)(input);
    if (!addressedOnlyTo(message, email))
      throw new Error('The rendered sign-in email has the wrong recipients');
  } catch (error) {
    diagnostic('email.delivery.failed', {
      reason: 'unexpected_error',
      ...diagnosticError(error),
    });
    throw error;
  }
  try {
    await options.email.send(message);
    diagnostic('email.delivery.succeeded');
  } catch (error) {
    diagnostic('email.delivery.failed', {
      stage: 'transport',
      reason: 'upstream_failure',
      ...diagnosticError(error),
    });
    throw error;
  }
}

export interface AuthOptions {
  database: ReturnType<typeof connectDatabase>;
  diagnostics?: DiagnosticOptions;
  origin: string;
  secret: string;
  email: EmailSender;
  /**
   * Opt in to trusting these forwarded headers, in order, for the client IP.
   * Only set this behind a proxy that overwrites them. Without it, Node counts
   * the socket address and ignores every client-supplied IP header.
   */
  ipAddressHeaders?: string[];
  sessionPolicy?: 'single' | 'multiple';
  accountLinking?: 'explicit' | 'same-email';
  /** Accept these providers' verified email assertions without a local email code. */
  trustedEmailProviders?: Provider[];
  /** Permit provider-only accounts; their public session email is null. */
  allowMissingEmail?: boolean;
  /** Remember the last successful method in a readable, non-authenticating 30-day cookie. */
  rememberLoginMethod?: boolean;
  oauth?: OAuthSettings;
  hooks?: AuthHooks;
  /** Keeps a hook's pending promise alive past the response; the Workers adapter passes `ExecutionContext.waitUntil`. */
  waitUntil?: (promise: Promise<unknown>) => void;
  appName?: string;
  /**
   * The sender of the default sign-in email, and `from` in `renderEmail`'s
   * input. Defaults to `signin@<hostname of origin>`, or an address literal
   * such as `signin@[127.0.0.1]` or `signin@[IPv6:::1]` for an IP origin, so a
   * deployment that forgets it is refused by its mail provider rather than
   * sending as another domain. Surrounding whitespace is trimmed, and a blank
   * string counts as omitted, so a preview that blanks its mail bindings keeps
   * working. `postmarkEmail`'s own `from` argument overrides any message
   * sender.
   */
  emailFrom?: string;
  /**
   * Composes the sign-in email; defaults to `defaultSignInEmail`. The message
   * must be addressed only to `input.email` (no other `to`, `cc` or `bcc`): any
   * other recipients, or a throw, fail the send with an
   * `email.delivery.failed` diagnostic and nothing is delivered. Escape
   * interpolated values in `html` with `escapeHtml` from `pgstencil`.
   */
  renderEmail?: (
    input: SignInEmailInput,
  ) => EmailMessage | Promise<EmailMessage>;
  /**
   * Digits in an emailed sign-in code; defaults to 8. An address is sent at
   * most 20 codes in each day-long window, with three guesses each, so a
   * window's guesses succeed with odds of at most 60 in a million at 6 digits.
   */
  otpLength?: 6 | 7 | 8;
  successPath?: string;
  errorPath?: string;
}

export type AuthAppOptions = Omit<AuthOptions, 'database'> & {
  databaseUrl: string;
};

function hookFailed(options: AuthOptions, error: unknown) {
  try {
    if (options.hooks?.onError) options.hooks.onError(error);
    else
      diagnostic('auth.hook.failed', {
        reason: 'unexpected_error',
        ...diagnosticError(error),
      });
  } catch {
    // An error handler that throws cannot reach authentication either.
  }
}

/** Starts a hook without awaiting it, so its failure or delay stays out of the auth flow. */
function runHook(options: AuthOptions, hook: () => void | Promise<void>) {
  try {
    const result = hook();
    if (result && typeof result.then === 'function') {
      const settled = Promise.resolve(result).catch((error) =>
        hookFailed(options, error),
      );
      try {
        options.waitUntil?.(settled);
      } catch (error) {
        hookFailed(options, error);
      }
    }
  } catch (error) {
    hookFailed(options, error);
  }
}

/** Linking never creates a session, so only these two routes reach a login hook. */
function loginMethod(
  context: {
    path?: string | undefined;
    params?: Record<string, string | undefined> | undefined;
  } | null,
): LoginMethod | null {
  if (context?.path === '/sign-in/email-otp') return 'email';
  const provider = context?.params?.id;
  return context?.path?.startsWith('/callback/') &&
    providers.includes(provider as Provider)
    ? (provider as Provider)
    : null;
}

export function authOptions(options: AuthOptions): BetterAuthOptions {
  if (new URL(options.origin).origin !== options.origin)
    throw new Error('Auth requires a canonical origin');
  if (options.secret.length < 32)
    throw new Error('Auth secret must contain at least 32 characters');
  const otpLength = options.otpLength ?? 8;
  if (![6, 7, 8].includes(otpLength))
    throw new Error('Auth otpLength must be 6, 7 or 8');
  for (const path of [options.successPath ?? '/', options.errorPath ?? '/']) {
    if (
      !path.startsWith('/') ||
      new URL(path, options.origin).origin !== options.origin
    )
      throw new Error(
        'Auth redirect paths must stay on the application origin',
      );
  }
  const secure = options.origin.startsWith('https:');
  return {
    appName: options.appName ?? 'pgstencil',
    baseURL: options.origin,
    secret: options.secret,
    database: { db: options.database, type: 'postgres', transaction: true },
    telemetry: { enabled: false },
    logger: { disabled: true },
    socialProviders: socialProviders(options.oauth, options.allowMissingEmail),
    onAPIError: {
      errorURL: options.origin + (options.errorPath ?? '/'),
      onError: (error) => {
        // Expected 4xx responses are recorded by auth.rejected after dispatch.
        if (isAPIError(error) && error.statusCode < 500) return;
        diagnostic('request.failed', {
          reason: 'unexpected_error',
          ...diagnosticError(error),
        });
      },
    },
    user: {
      validateUserInfo: async ({ user, source }, context) => {
        if (typeof user.email === 'string' && isIdentityEmail(user.email)) {
          const provider = source.oauth?.providerId as Provider;
          const profile = source.oauth?.profile;
          if (
            options.allowMissingEmail &&
            source.method === 'oauth' &&
            options.oauth?.[provider] &&
            user.emailVerified === false &&
            user.email ===
              identityEmail(
                provider,
                options.oauth[provider].clientId,
                providerSubject(provider, profile),
              )
          )
            return;
          diagnostic('auth.oauth.failed', {
            provider,
            stage: 'profile',
            reason: 'reserved_email',
          });
          return { error: 'Reserved email address' };
        }
        if (
          source.method === 'oauth' &&
          (user.emailVerified !== true ||
            typeof user.email !== 'string' ||
            !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(user.email))
        ) {
          diagnostic('auth.oauth.failed', {
            provider: source.oauth?.providerId as Provider,
            stage: 'profile',
            reason: 'unverified_email',
          });
          return { error: 'A verified email address is required' };
        }
        if (
          options.accountLinking === 'same-email' &&
          source.method === 'oauth' &&
          source.action !== 'sign-in'
        ) {
          const email = user.email?.toLowerCase() ?? '';
          const profile = source.oauth?.profile;
          const authoritative =
            options.trustedEmailProviders?.includes(
              source.oauth?.providerId as Provider,
            ) ||
            source.oauth?.providerId === 'apple' ||
            (source.oauth?.providerId === 'google' &&
              (email.endsWith('@gmail.com') ||
                (typeof profile?.hd === 'string' && profile.hd.length > 0)));
          if (!authoritative) {
            // An email OTP proves current ownership where the provider cannot.
            // Only the still-live session created by that OTP can supply proof.
            const proof = await getSessionFromCtx(context);
            if (
              !proof ||
              proof.user.email.toLowerCase() !== email ||
              Date.now() - proof.session.createdAt.getTime() >= 600_000 ||
              !(
                await sql`SELECT id FROM session WHERE id = ${proof.session.id} AND "emailAuthenticated" = true AND "expiresAt" > ${new Date()}`.execute(
                  options.database,
                )
              ).rows.length
            ) {
              diagnostic('auth.oauth.failed', {
                provider: source.oauth?.providerId as Provider,
                stage: 'profile',
                reason: 'mailbox_proof_required',
              });
              return { error: 'email_verification_required' };
            }
          }
        }
      },
    },
    // Keep production security enabled under NODE_ENV=test as well.
    advanced: {
      // SQL is verified before deployment; avoid background introspection racing
      // a request-scoped Worker pool's teardown.
      database: { validateSchema: false },
      useSecureCookies: false, // Names below carry __Host- themselves; avoid a second prefix.
      cookiePrefix: secure ? '__Host-pgstencil' : 'pgstencil',
      defaultCookieAttributes: {
        secure,
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      },
      disableOriginCheck: false,
      disableCSRFCheck: false,
      // protectAuth overwrites this header from a trusted source on every request.
      ipAddress: { ipAddressHeaders: [clientIpHeader] },
    },
    // Workers are request-scoped; an in-memory limiter would reset every request.
    rateLimit: {
      enabled: true,
      storage: 'database',
      customStorage: rateLimitStorage(options.database, options.secret),
    },
    session: {
      additionalFields: {
        emailAuthenticated: {
          type: 'boolean',
          required: true,
          defaultValue: false,
          input: false,
          returned: false,
        },
        singleSession: {
          type: 'boolean',
          required: true,
          defaultValue: false,
          input: false,
          returned: false,
        },
      },
      freshAge: 10 * 60,
      expiresIn: 24 * 3600,
      disableSessionRefresh: true,
      cookieCache: { enabled: false },
    },
    // Better Auth queues every `after` hook until its transaction commits.
    databaseHooks: {
      user: {
        create: {
          after: async () => {
            const hook = options.hooks?.userCreated;
            if (hook) runHook(options, () => hook());
          },
        },
      },
      account: {
        create: {
          before: async (account) => ({
            data: {
              ...account,
              accessToken: null,
              refreshToken: null,
              idToken: null,
            },
          }),
        },
        update: {
          before: async (account) => ({
            data: {
              ...account,
              accessToken: null,
              refreshToken: null,
              idToken: null,
            },
          }),
        },
      },
      session: {
        create: {
          before: async (session, context) => ({
            data: {
              ...session,
              singleSession: options.sessionPolicy === 'single',
              emailAuthenticated: context?.path === '/sign-in/email-otp',
            },
          }),
          after: async (_session, context) => {
            const hook = options.hooks?.login;
            const method = loginMethod(context);
            if (hook && method) runHook(options, () => hook({ method }));
          },
        },
      },
    },
    account: {
      encryptOAuthTokens: true,
      storeAccountCookie: false,
      storeStateStrategy: 'database',
      accountLinking: {
        disableImplicitLinking: options.accountLinking !== 'same-email',
        allowDifferentEmails: options.accountLinking !== 'same-email',
      },
    },
    plugins: [
      verifiedOidc,
      ...(options.rememberLoginMethod
        ? [
            lastLoginMethod({
              cookieName: secure
                ? '__Host-pgstencil.last_login_method'
                : 'pgstencil.last_login_method',
              storeInDatabase: false,
              customResolveMethod: (context) =>
                context.path === '/sign-in/email-otp' ? 'email' : null,
              // Do not record failed callbacks, cookie clearing, or explicit linking.
              beforeStoreCookie: (context) => !!context.context.newSession,
            }),
          ]
        : []),
      emailOTP({
        otpLength,
        expiresIn: otpExpiresInSeconds,
        allowedAttempts: 3,
        storeOTP: {
          hash: async (otp) => keyed(options.secret, 'email-otp', otp),
        },
        async sendVerificationOTP({ email, otp, type }) {
          if (isIdentityEmail(email)) throw new Error('Not a delivery address');
          // Only sign-in is enabled; Better Auth's other email-code flows stay off.
          if (type !== 'sign-in')
            throw new Error(`Email codes are not supported for ${type}`);
          await sendSignInEmail(options, email, otp);
        },
      }),
    ],
  };
}

export function createAuthApp(options: AuthAppOptions) {
  const db = connectDatabase(options.databaseUrl);
  const auth = betterAuth(authOptions({ ...options, database: db }));
  const app = new Hono();
  if (options.diagnostics)
    app.use('*', async (c, next) => {
      c.res = await observeRequest(
        c.req.raw,
        options.diagnostics!,
        async () => {
          await next();
          return c.res;
        },
      );
    });
  app.use('*', async (c, next) => {
    await next();
    const operation = requestOperation(c.req.raw);
    if (c.res.status >= 400)
      diagnostic('auth.rejected', {
        operation,
        status: c.res.status,
        reason: c.res.status === 429 ? 'rate_limited' : 'request_rejected',
      });
    else if (operation === 'auth.logout') diagnostic('auth.logout');
    else if (
      (operation === 'auth.email.verify' ||
        operation === 'auth.oauth.callback') &&
      c.res.headers
        .getSetCookie()
        .some(
          (cookie) =>
            cookie.includes('.session_token=') && !cookie.includes('Max-Age=0'),
        )
    )
      diagnostic('auth.login.succeeded', {
        operation,
        provider:
          operation === 'auth.oauth.callback'
            ? (new URL(c.req.url).pathname.split('/').at(-1) as Provider)
            : undefined,
      });
  });
  protectAuth(app, { ...options, database: db });
  app.on(['POST', 'GET'], '/api/auth/*', async (c) =>
    publicAuthResponse(
      await oauthRequest(c.req.raw, auth, { ...options, database: db }),
    ),
  );
  app.get('/api/providers', (c) => c.json(Object.keys(options.oauth ?? {})));
  app.onError((error, c) => {
    diagnostic('request.failed', {
      operation: requestOperation(c.req.raw),
      reason: 'unexpected_error',
      ...diagnosticError(error),
    });
    return c.json({ message: 'Authentication failed; please try again' }, 500);
  });
  return {
    app,
    auth,
    db,
    close: async () => {
      try {
        await auth.$context;
      } finally {
        await db.destroy();
      }
    },
  };
}
