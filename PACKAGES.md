# Consuming pgstencil

Three packages share one version, the `version` in each `packages/*/package.json`: `pgstencil` (infrastructure, test primitives and the database CLI), `@pgstencil/auth` (sign-in on Better Auth: email codes, OAuth providers, sessions and a Workers adapter), and `@pgstencil/stripe` (SaaS billing and StripeDev). They are published to npm as 0.x releases, so a minor release may break compatibility; [CHANGELOG.md](CHANGELOG.md) says how an application adapts.

Run `pnpm packages:pack` to produce the three archives in `dist/packages`. They contain ESM JavaScript, TypeScript declarations, the MIT license, and required SQL/Compose assets. Workspace development uses source exports; packing switches the exports to compiled files. Nothing runs migrations during install.

Copy the tarballs to a consumer's `vendor/` directory, depend on them using `file:` paths, and override all three package names to those same paths in the consumer's pnpm configuration. The override for `pgstencil` ensures auth and billing's peer also resolves locally. `packages:pack` refuses a modified build input tree, because an untracked file under `migrations` would otherwise ship in the archive; `--allow-dirty` overrides that for a local experiment. Commit the archives and lockfile together for a reproducible temporary distribution. An application that installs a released version from npm uses an ordinary version range instead, with no overrides.

Every archive carries `package/dist/provenance.json`, holding the 40-character `commit` it was packed from plus `"dirty": true` when `--allow-dirty` packed a modified tree. Read it without unpacking the archive: `tar -xOf vendor/pgstencil-0.1.0.tgz package/dist/provenance.json`. That path is the contract; nothing else in the archive identifies its source, since npm's `gitHead` is absent from a `pnpm pack` of a private package. A consumer should record the commit it vendored, re-derive it from the archive on every build, and refuse an archive whose commit differs or that is marked dirty. `pnpm packages:verify` makes the same assertion against this checkout's `HEAD`, so a stale archive fails CI here. Having recovered the commit, a consumer confirms it was audited by reading its check run — `gh api repos/diffplug/pgstencil/commits/<sha>/check-runs` lists `security-audit`, which succeeds only when that commit's audit against [SECURITY.md](SECURITY.md) reached `VERDICT: PASS`.

`pnpm packages:verify` builds, packs, installs into an unrelated temporary pnpm project, checks TypeScript declarations, and runs a Better Auth email sign-in, a required-card trial and the `pgstencil` CLI against a real cloned database. The project declares each peer at the version this workspace tests, and fails on an unmet peer. It shares this repository's Docker service state, but loads all code and SQL from installed archives. The consumer directory is printed for inspection.

## Dependencies

Applications declare pgstencil's peer dependencies themselves: `kysely` for every package, `hono` for `@pgstencil/auth`, and `stripe` for `@pgstencil/stripe`. Auth and billing also peer on the `pgstencil` released with them. A library is a peer when the application and pgstencil must share one copy. Either objects cross the boundary, or the library holds module-level state. Kysely and Hono classes have private fields, so two copies are incompatible types. `pgstencil/diagnostics` keeps its request scope in `AsyncLocalStorage`. The application updates each shared library once, and pgstencil uses that copy. pnpm reports a release outside a peer range; pgstencil must widen the range first. `stripe` is the exception to taking each update as it comes: every minor release changes the Stripe API version that webhooks must match, so an application pins it with `~` and moves it as [BILLING.md](BILLING.md#moving-to-a-new-stripe-api-version) describes.

Every other dependency is private: pgstencil owns its version and applications do not import it. Better Auth is deliberately private. pgstencil imports its internal subpaths and tests login and linking rules against specific releases, so it is pinned to the exact release CI tested. Even a patch can change internals pgstencil reads (1.7.7 renamed its OAuth state rows), so each Better Auth upgrade reaches applications only through a pgstencil release. A new login provider or Better Auth plugin belongs in `@pgstencil/auth`, not in an application. Private ranges start at the version pgstencil's CI tested. dormouse-bot's weekly [dependency update](.claude/skills/dependency-update/SKILL.md) raises that floor, and the next release carries it into each application.

### Tooling peers

pgstencil's test, migration, snapshot and code-generation tooling loads optional peers, so a production install leaves them out. No entry point or bin imports them statically, and only the ones below load them; `scripts/runtime-deps.test.mjs` and `pnpm packages:verify` fail otherwise. An application using the tooling adds the peers it needs, usually as devDependencies:

| Entry point           | Optional peer         | Loaded when                                                                                                                          |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `pgstencil/database`  | `testcontainers`      | Local services start or reattach: `ensureServices`, `prepareTemplate`, `allocateDatabase`, `developmentDatabase`                     |
| `pgstencil/database`  | `node-pg-migrate`     | `migrate` runs, including inside `allocateDatabase` and `developmentDatabase`                                                        |
| `pgstencil/testing`   | both of the above     | `createTestContext`                                                                                                                  |
| `pgstencil/snapshots` | `cheerio`, `turndown` | The module is imported                                                                                                               |
| `pgstencil` command   | `kysely-codegen`      | `pgstencil types` or `pgstencil verify` runs with a `types` entry configured; its other commands need the `pgstencil/database` peers |

```sh
pnpm add -D testcontainers node-pg-migrate cheerio turndown kysely-codegen
```

Reading migration sources (`defaultMigrations`, `readMigrations`, `validateMigrations`, `appliedMigrations`) needs none of them. A release step that migrates a persistent database needs `node-pg-migrate`, which peers on `pg`, but not `testcontainers`; make it a regular dependency if that step runs from a production install. A missing peer fails with an error naming the package and the entry point that needs it. The peer ranges start at the versions pgstencil's CI tests, and pgstencil widens them as for any peer.

## Releasing

The three packages share one version. A release is a pull request that raises `version` in all three `package.json` files and moves [CHANGELOG.md](CHANGELOG.md)'s Unreleased entries under that version: a patch for a fix or compatible addition, a minor for a breaking change, since these are 0.x. Nothing else triggers one.

After that merges, [`release.yml`](.github/workflows/release.yml) finds any version npm does not have, waits for `security-audit` to pass on that commit, and **stages** the packages from the `publish` environment, which admits only `main`. A staged package is not public. Approve each one, core first because auth and billing peer on it:

```sh
npm stage list
npm stage download <stage-id>   # `dist/provenance.json` must name the audited commit
npm stage approve <stage-id>    # asks for 2FA
```

Each package's trusted publisher on npmjs.com names this repository, `release.yml` and the `publish` environment, and leaves "can also publish directly with `npm publish`" unchecked, so the workflow can stage but never publish. Package access is set to require 2FA and disallow tokens. Applications receive an approved release as an ordinary dependency update. Changes that are not released yet reach an application through the packed archives described above.

Version 0.2.0 was published by hand from commit `e79cc4d`, after its audit passed.

## Application composition

Production imports use `pgstencil`, `pgstencil/postgres`, `pgstencil/diagnostics`, `@pgstencil/auth` and `@pgstencil/stripe`. Docker startup and test fixtures are opt-in imports through `pgstencil/database`, `pgstencil/testing`, and `@pgstencil/stripe/testing`; the first two need the [tooling peers](#tooling-peers).

The database tooling uses the current working directory as the project root, or `PGSTENCIL_PROJECT_ROOT` when explicitly set. State goes in that project's `.pgstencil`; its Docker Compose project name derives from the project path. A project can supply `compose.yaml`, otherwise the package's bundled default is used. `pgstencil.json` in the project root lists the SQL sources as `migrations`: one directory or an ordered list, each inside the project root (a path resolving outside it is refused), defaulting to `migrations`. The file is validated when `pgstencil/database` is imported, and an unknown key is an error. The [CLI](README.md#change-the-schema), `defaultMigrations`, and `createTestContext()`, `allocateDatabase()` and `developmentDatabase()` without a source argument all use that list. A package's source is named by its installed path in `pgstencil.json`, or by its export in code:

```ts
import { betterAuthMigrations } from '@pgstencil/auth/better-auth-migrations';
import { billingMigrations } from '@pgstencil/stripe/migrations';
const sources = [
  betterAuthMigrations,
  billingMigrations,
  applicationMigrations,
];
```

Every source is an append-only ordered directory of numbered SQL files. Filenames must be globally unique; include a package/application label, such as `100_shop_purchases.sql`. Each source's applied history must remain a prefix of that source's current files. A package can therefore introduce a new migration with a lower number than another source's already-applied migration. Pending files execute in filename order, and every applied file retains checksum protection. Test package upgrades against existing application data as well as clean initialization.

Auth reserves `public.user`, `session`, `account`, `verification`, `rateLimit`, `pgstencil_auth_limits` and `pgstencil_oauth_claims`. Billing reserves the `pgstencil_billing` schema. Application SQL must avoid those names.

The project is MIT licensed and hosted at [diffplug/pgstencil](https://github.com/diffplug/pgstencil). Releases reach npm through trusted publishing, as described in [Releasing](#releasing). The local archives remain for trying unreleased changes; they are ordinary npm package artifacts, so moving between them and a released version needs no submodules or source-loader integration.

## Better Auth integration

`@pgstencil/auth` is a fixed sign-in policy on Better Auth. Node hosts import
`createAuthApp` from `@pgstencil/auth` (or `@pgstencil/auth/better-auth`, the
same module); Workers use the request-scoped
`@pgstencil/auth/better-auth-workers` adapter:

```ts
import {
  createBetterAuthWorker,
  type BetterAuthWorkerBindings,
} from '@pgstencil/auth/better-auth-workers';
import { postmarkEmail } from '@pgstencil/auth/postmark';

type Env = BetterAuthWorkerBindings & {
  POSTMARK_SERVER_TOKEN: string;
  EMAIL_FROM: string;
};
const auth = createBetterAuthWorker<Env>({
  appName: 'Your App',
  sessionPolicy: 'single', // Default: 'multiple'.
  accountLinking: 'same-email', // Default: 'explicit'.
  trustedEmailProviders: ['google', 'apple', 'facebook'], // Skip the extra mailbox code.
  allowMissingEmail: true, // Optional: provider-only accounts have public email: null.
  successPath: '/profile',
  errorPath: '/login',
  email: (env) => postmarkEmail(env.POSTMARK_SERVER_TOKEN, env.EMAIL_FROM),
  emailFrom: (env) => env.EMAIL_FROM,
});
```

Supply an environment type extending `BetterAuthWorkerBindings` with the email
bindings used by your application. Forward `/api/auth/*` and `/api/providers` to
`auth.fetch(request, env, executionCtx)`. Bind `HYPERDRIVE`, `APP_ORIGIN`, and
`AUTH_SECRET`; paired provider credentials enable OAuth. A consumer can strip
provider bindings in its preview entry to guarantee email-only previews.

Use `betterAuthMigrations` from `@pgstencil/auth/better-auth-migrations`. A
database that applied the code/link auth migrations of releases before 0.5.0
(`001_auth.sql`, `002_oauth.sql`, `004_oauth_workers.sql`) must keep those three
files as a source of its own, byte for byte, because the package no longer ships
them and applied SQL stays under checksum validation; [CHANGELOG.md](CHANGELOG.md)
has the steps.

### Sign-in email

The email-code message is sent through the `email` sender you inject.
`emailFrom` sets its sender, trimmed; without it, or when it is blank, the
sender is `signin@<hostname of origin>` (`signin@[<address>]` for an IPv4
origin and `signin@[IPv6:<address>]` for an IPv6 one), so a deployment that forgets it is refused by its
mail provider instead of sending as another domain. On Workers, `emailFrom` may
be `(env) => env.EMAIL_FROM`. `postmarkEmail(token, from)` always sends from its
own `from` argument, whatever the message says.

`renderEmail` replaces the wording. It receives
`{ email, otp, expiresInMinutes, appName, from }` and returns an `EmailMessage`,
or a promise of one; `defaultSignInEmail` is the built-in renderer, which a
custom one can call and adjust. The message must be addressed to `email` alone,
with no `cc` or `bcc`: any other recipient, or a renderer that throws, delivers
nothing and records an `email.delivery.failed` diagnostic. Escape every value
you interpolate into `html` with `escapeHtml` from `pgstencil`, or from
`pgstencil/email` in code a browser also loads: that subpath exports the email
types, `EmailDev` and `escapeHtml` and imports no Node built-in. Better Auth
answers a send request 200 whether or not delivery succeeded, so watch that
diagnostic rather than the response.

`otpLength` sets the code's digits: 8 by default, or 6 or 7. A code allows three
guesses and an address is sent at most 20 codes in a day-long window that opens
with its first code, so at six digits a window's guesses at one address succeed
with odds of at most 60 in a million. Two windows can meet, so any 24 hours can
hold up to twice that.

Node hosts use `createAuthApp({databaseUrl, origin, secret, email, ...})` and call
`close()` before returning their database lease. Serve `app.fetch` through
`@hono/node-server`, passing its `env` along: the socket in `env.incoming` is the
client IP that Better Auth's per-IP limiter and pgstencil's per-IP email budget
count, and any client-sent `x-pgstencil-client-ip` is overwritten. Behind a
reverse proxy, opt in with `ipAddressHeaders: ['x-real-ip']`, naming a
single-address header the proxy overwrites on every request; never name one a
client can set. A request with neither shares one bucket. The Workers adapter
always counts `cf-connecting-ip`. Stored limiter keys are HMACs under
`AUTH_SECRET`, never raw addresses. Tests bundle their application
with esbuild's `inject` set to the **actual module file** resolved from
`@pgstencil/auth/better-auth-testing`. Injecting a re-export shim does not work.
Use that module's `deterministicScope.run({time, random, outboundFetch}, action)`
for app creation and requests. Never inject it into production builds.

The [working example](examples/better-auth/README.md) documents the HTTP protocol,
security choices, native session-token storage tradeoff, test coverage and
provider callback registration. `packages:verify` installs and exercises this
integration from the tarball alongside the Stripe package.

### Account linking policies

`accountLinking: 'explicit'` (default) requires an authenticated Connect action
and permits different verified emails. `same-email` enables automatic matching
and makes POST `/api/auth/link-social` return 404, including for signed-in users.
Google always requests its account chooser. Existing provider bindings remain
stable if a provider later changes its email; policy changes do not unlink them.

By default, for a new identity in `same-email` mode, Apple and Google Gmail/Workspace can
establish mailbox ownership. Google third-party addresses, Facebook and GitHub
require a live email-OTP session for the same address, less than ten minutes old.
OAuth-only sessions cannot supply this proof. Unverified/missing provider email
still fails closed. `trustedEmailProviders` skips the extra email-OTP proof for the
listed providers. It trusts their verified email assertions (including Facebook’s
authenticated profile email) for both signup and automatic same-email linking.
Case-insensitive matching does not collapse aliases or relay
addresses. Apple Hide My Email therefore creates a separate account.

The fallback callback redirects to `errorPath` with
`error=email_verification_required&provider=google` (or the relevant provider).
Show an email-code form, verify that provider account's email with the normal
email-OTP API, then retry `/api/auth/sign-in/social` in that browser. Do not redirect
to Profile merely because this intermediate email login created a session. On
success, the native provider binding makes future OAuth logins code-free. Allow
cancelling the continuation to use ordinary email login instead. The server checks
the proof; query parameters grant no authority and contain no email or tokens.

With `allowMissingEmail: true`, a verified provider identity can sign up without
an email. Better Auth requires a non-null email column, so pgstencil uses an
unverified, provider/client/subject-specific address at `identity.pgstencil.invalid`.
HTTP session responses expose that address as `email: null`; email-code routes
and the email sender reject that namespace. Never use internal Better Auth user
emails as delivery addresses without checking them. No SQL migration is needed.
Existing bindings retain their account and canonical email if provider email
permission disappears. Provider-only accounts stay provider-only even if the
provider later supplies an email; adopting an address or merging existing accounts
requires a separate account-recovery flow. Without a common email or an existing
binding, different providers cannot be matched automatically.

`rememberLoginMethod: true` enables Better Auth's last-login-method plugin with
no database field. A successful login sets a readable 30-day cookie containing
only `email` or a provider ID. Failed attempts and explicit links do not update
it; logout retains it. The name is `__Host-pgstencil.last_login_method` on HTTPS
and `pgstencil.last_login_method` locally. This is an untrusted display hint,
never proof of identity or a replacement for a session. New browsers/private
windows and cleared cookies have no hint.

`hooks` lets an application count sign-ups and logins without reading auth
tables. `userCreated()` runs after a new user's row commits and receives
nothing. `login({ method })` runs after a login's session commits, where
`method` is `email` or the provider ID; linking a provider to a signed-in
account, a failed attempt and sign-out never call it. Neither receives a user,
session, email or token. pgstencil starts each hook without awaiting it: a hook
that throws, rejects or never settles cannot fail or delay authentication.
`hooks.onError` receives the failure; without it, an `auth.hook.failed`
diagnostic records it when diagnostics are enabled. A hook's pending promise is
handed to `waitUntil` when the host supplies one; `createBetterAuthWorker`
passes the request's `ExecutionContext.waitUntil` and takes
`hooks: (env) => ({ ... })`, so a hook can reach its bindings. Hooks are
best-effort counters: a crash between commit and hook loses the count.

The Better Auth integration also supports `microsoft` with `MICROSOFT_CLIENT_ID`
and `MICROSOFT_CLIENT_SECRET`. Its callback is `/api/auth/callback/microsoft`.
Personal and work/school accounts are supported; verified email can participate
in same-email linking. Unverified email does not establish an account match.
[Microsoft configuration and identity checks](examples/better-auth/README.md#microsoft)
include the optional ID-token claims needed for email matching.

## Structured diagnostics

`pgstencil/diagnostics` provides opt-in JSON diagnostics without a logging dependency.
Wrap your outer request handler with `observeRequest(request, { revision: buildSha },
async () => app.fetch(request, env, ctx))`. Node `createAuthApp` and the Better Auth
Workers adapter also accept `diagnostics: {}` when no outer wrapper is needed.
Nested wrappers reuse one server-generated UUID, returned in `X-Request-ID`.
Failed OAuth redirects include `request_id` for support; it grants no authority.

Auth records distinguish state validation, token exchange, key fetching, ID-token
and profile checks, login, logout, rejection and email delivery. Stripe records
verified webhook receipt, committed processing and failures, including the Stripe
event ID. For jobs and webhooks outside a request wrapper, use
`withDiagnostics(options, () => billing.handleWebhook(...))`. The database webhook
ledger remains the durable record; logs are diagnostic and may expire or be lost.

Only enumerated categories, bounded numbers, booleans and validated correlation
identifiers are emitted. No raw paths, query strings, request bodies, headers,
emails, tokens, SQL, error messages or stacks are serialized. Token-check flags
are untrusted diagnostic hints; they never change authentication decisions.
The default sink writes JSON to console. Cloudflare hosts should enable Workers
Logs, disable automatic invocation logs, and enable query-string redaction.
Other application/platform logging must be configured separately.

Tests can inject `sink`, `time: DevTime`, and `requestId`. AsyncLocalStorage isolates
concurrent requests; there are no global time patches. Logging sink failures are
ignored so they cannot change authentication or payment outcomes. Successful
static requests are omitted; API completions include status and elapsed time.
