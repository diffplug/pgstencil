# Stripe subscriptions

A trial, when configured, requires a card. Signing in or opening Checkout grants no access. Checkout collects payment details, creates a Stripe subscription with the configured trial, and Stripe charges the selected plan's price when the trial ends unless the customer cancels. `trialDays: 0` charges at Checkout with no trial. The example sells monthly and yearly plans with a 14-day trial. The yearly discount is the amount of the yearly Price; there is no coupon system.

`pnpm dev` enables local StripeDev automatically. Sign in with a code from `/dev/emails`, open `/billing`, choose a plan, and confirm the simulated card collection. No actual card number or Stripe key is used. The simulator retains its state in `.pgstencil/stripe-dev.json` beside the persistent development database. Use one interactive development process per project and a stable `PORT` when retrying unfinished operations across restarts. Tests use independent databases, ports, clocks and simulator state.

## Integration

`@pgstencil/stripe` exports `Billing`, the official `Stripe` SDK, and `BillingDB`. `/migrations` exports `billingMigrations`; compose it with your auth and application SQL directories using `readMigrations([...])` or `allocateDatabase([...])`. Migration filenames must be globally unique and sort in dependency order. Billing tables live in `pgstencil_billing`. Applying migrations is an explicit application/deployment operation.

Construct `Billing` with a Kysely connection, a Stripe SDK instance, your `Time` and `RandomSource`, and:

```ts
{
  prices: { monthly: 'price_...', yearly: 'price_...' },
  trialDays: 14,
  // managedPayments: true,
  // automaticTax: true,
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
  live: true,
  origin: 'https://your-app.example',
  returnPath: '/billing',
  // portalConfiguration: 'bpc_...',
}
```

Your routes supply the authorized billing-owner ID; `Billing` never authenticates anyone. An owner can be a user or an organization. Never accept a customer ID, price ID, return URL, quantity or owner ID directly from a browser without authorization. [The example's routes](examples/better-auth/src/billing.ts) demonstrate it on the Better Auth integration: a live session whose user ID is the owner, POSTs that require the exact application `Origin` and a JSON body, fixed server-side return paths, and raw signed webhook handling. [SECURITY.md](SECURITY.md#stripe-webhooks) lists what `Billing` guarantees and what stays the application's.

`checkout(owner, email, plan)` takes a configured plan name and returns an operation ID, hosted URL, and the `priceId` it charges; `email` may be null for an owner without one, and Stripe Checkout then collects it onto the customer (the first email recorded for an owner is the customer's); any other name throws `BillingError` with status 400, so an adapter may pass the submitted plan name through. `confirmCheckout(owner, operation)` checks ownership and retrieves authoritative Stripe state; a success URL alone never grants access. `portal(owner)` opens Stripe's hosted portal. `cancelCheckout(owner)` expires an unfinished Checkout before a different plan is selected; `checkout(..., { replace: true })` does that itself, instead of refusing another plan while one is open. `reconcile(owner)` repairs missed webhook state. Use it periodically for existing billing accounts as well as when displaying billing. `status(owner)` reads the synchronized entitlement without making network requests; its `plan` is the configured name whose Prices include the subscription's Price. `customerOf(owner)` returns the owner's Stripe customer ID, null before checkout created one, and `ownerOfCustomer(customer)` the owner of a customer ID or object, null for one pgstencil did not create; neither makes network requests, so an application never reads `pgstencil_billing.accounts` itself.

`checkout(owner, email, plan, { ref })` takes an optional attribution label, such as the link that led to the purchase: 1–40 lowercase letters, digits, `:` or `-`, else `BillingError` 400 before any write. It is stored on the operation (migration 006) and sent as `pgstencil_ref` in the Checkout Session's and subscription's metadata; pgstencil writes that key itself, so a ref cannot replace `pgstencil_owner` or `pgstencil_operation`. An open Checkout keeps the ref it was opened with, and its retries resend it, so a later click's ref never changes its idempotent parameters; a checkout without a ref sends exactly the parameters it did before. `completedCheckout(event, trx)` reads a verified `checkout.session.completed` event back as `{ operation, ownerId, plan, priceId, ref }` from the stored operation, and returns null for any other event or a Checkout pgstencil did not open. Call it inside `webhook`'s `apply` with its transaction to count a completion exactly once, never on redelivery.

Access requires exactly one current subscription — a status in the exported `SUBSCRIBED` list (`trialing`, `active`, `past_due`, `unpaid`, `paused`, `incomplete`) — and that it is `trialing` before its trial end or `active` before its period end. Other statuses deny access. A `paused` subscription, which Stripe's pause endpoint, a customer portal configured with `subscription_pause`, or a trial ending without a payment method produces, therefore grants nothing yet still blocks another checkout; resuming it starts a new period, and its webhook restores access. There is no implicit payment-failure grace period. Cancellation scheduled for period end retains access until that deadline. Trial eligibility is consumed once a subscription is observed and never resets when it is canceled. This is per billing owner, not a guarantee against a person creating multiple accounts.

## Access in SQL

Migration 007's view `pgstencil_billing.owner_access` holds that rule once, for an application's own queries: one row per owner holding exactly one current subscription, with its `subscription_id`, `price_id`, `status`, and `access_until`, the instant it stops granting access (null when its status grants none). An owner grants access at time T when its row has `access_until > T`; an owner without a row has none. `status()` reads the same view and compares against the injected clock, so the two cannot disagree; application SQL passes the clock it means, such as `now()`:

```sql
SELECT EXISTS (
  SELECT FROM pgstencil_billing.owner_access a
  WHERE a.owner_id = $1 AND a.access_until > now()
    AND a.price_id = ANY ($2::text[])  -- only on these Prices, if wanted
) AS entitled
```

A filter on `owner_id` reaches the subscriptions index through the view. The view runs with its owner's privileges, so a read-only role needs only `GRANT USAGE ON SCHEMA pgstencil_billing` and `GRANT SELECT ON pgstencil_billing.owner_access`, and no grant on the tables beneath it. Grant it after migrating, since the schema is the package's.

`reconcileStale({ limit })` repairs missed renewals from a scheduled job: it reconciles up to `limit` (1–1000) owners, in a random order, that hold an `active` or `trialing` subscription yet no access by `owner_access` at the injected clock — a renewal or trial conversion whose webhook never arrived, or more than one current subscription. Every chosen owner is tried; it returns `{ reconciled, failed }`, the owner IDs reconciled and each failure as `{ ownerId, error }`. An owner Stripe has not moved on yet stays stale and is chosen again on a later run. It never chooses an owner whose row is `paused`, `past_due` or `unpaid`, so a missed resumption or recovered payment waits for that owner's next event or `reconcile(owner)`; nor one whose row still grants access, so a missed cancellation keeps access until the period end, when the owner becomes stale.

`reconcileAll({ dryRun, pageSize })` reconciles every owner holding a Stripe customer, one at a time in owner ID order, reading `pageSize` (1–1000, default 100) owners per query, for a one-off pass such as after [moving the API version](#moving-to-a-new-stripe-api-version). Each owner costs one `subscriptions.list` request per 100 of its subscriptions, sequentially, and one short transaction holding that owner's lock. It returns `{ checked, changed, failed }`: how many owners it tried, each owner whose subscription rows changed as `{ ownerId, before, after }` (the rows ordered by ID, compared without `updated_at`), and each failure as `{ ownerId, error }`, without stopping. Every changed owner is an event the webhook never applied. `dryRun: true` reconciles inside a transaction it rolls back, so it reports what would change and writes nothing.

## Plans and prices

`prices` maps each plan name (1–64 letters, digits, `_` or `-`) to one Stripe Price ID, or to several:

```ts
const ladder = ['price_f50', 'price_f60', 'price_f70'];
const prices = {
  monthly: 'price_monthly',
  yearly: 'price_yearly',
  founding: {
    // Every Price that grants this plan: the one offered now, earlier ones, later steps.
    recognized: ladder,
    // Runs on the server before each checkout; must return one of `recognized`.
    offer: async (billing) => {
      const sold = await billing.purchaseCounts(ladder, { refundDays: 30 });
      return ladder.find((price) => sold[price]! < 100) ?? ladder.at(-1)!;
    },
  },
};
```

`checkout(owner, email, plan, { expectPrice })` refuses to charge a Price the application did not show: `expectPrice(priceId)` is checked against the Price the checkout would charge — an open Checkout's when one is reused — before any Stripe write, and again under the owner's lock, so it may be called more than once. When it returns false, `checkout` throws `BillingError` with status 409 and `code: 'unexpected-price'`; a reused open Checkout is expired first, so the next request starts at the offered Price. A page that shows `offeredPrice(plan)` passes the Price it showed, so a buyer is never sent to a cohort's Price that sold out, or an earlier one an open Checkout kept, after the page loaded.

Each Price belongs to exactly one plan. A subscription on any recognized Price grants its plan, so retiring a Price means moving it off `offer` while keeping it in `recognized`; removing it entirely makes synchronization of its subscriptions fail closed. `offeredPrice(plan)` returns what a checkout started now would charge, for display. `checkout` resolves the offer before any Stripe write and stores it on the operation: a repeated or concurrent request reuses the open Checkout at the Price it opened with, even after the offer moves on. Concurrent buyers can therefore exceed a cohort by the number of Checkouts open when it fills.

`purchaseCounts(prices, { refundDays })` counts completed purchases per Price from synchronized rows, without network requests; every requested Price appears, with 0 when unsold. Given an array, such as `{ refundDays: [0, 30] }` for gross and net, it counts every window in one query and returns one record per window, in the same order. A subscription counts unless:

- its status is `incomplete` or `incomplete_expired` (Stripe never completed the first payment) or `missing` (Stripe no longer lists it);
- it ended no later than its trial end, so it was never charged; or
- it ended within `refundDays` of starting, a day being 24 hours.

`purchaseStanding(subscription, { refundDays })`, a pure function exported beside `Billing`, applies the same rule to one subscription, so an application never re-derives it: it returns `purchased`, or why not — `unpurchased`, `ended-in-trial` or `refund-window`, checked in that order. It takes a synchronized row (`status(owner).subscription`) or a Stripe subscription, such as a `customer.subscription.deleted` event's object; `refund-window` there is how a refund looks. `billing.planOf(priceId)` returns the configured plan a Price grants, or null for a Price the configuration no longer recognizes, without I/O.

pgstencil reads subscriptions, not invoices, charges or refunds. A refund alone changes nothing it sees: an application that refunds must also cancel the subscription immediately, inside the window, for the seat to return — with `end`, below. Inside the window it cannot tell a refund from an immediate cancellation without one, and either returns the seat; past it, a refund keeps the seat counted. A disputed charge counts until the subscription ends. Counts include only subscriptions pgstencil created and has synchronized; rows synchronized by a release before `started_at` existed count while they lack it, and gain it on the next sync.

### Ending a subscription

`end(owner, subscriptionId, { reason })` ends one of the owner's subscriptions in Stripe at once, with `prorate: false` and `invoice_now: false`, so nothing is credited or billed, then reconciles; refunding is the application's. It first resynchronizes the owner under the owner's lock, and records `reason` — 1–40 lowercase letters, digits, `:` or `-`, else it throws — as the row's `end_reason` (migration 008) before that lock is released, so the `customer.subscription.deleted` webhook, which waits on the same lock, reads it in its context. It returns `true` when it ended the subscription, and `false`, sending and recording nothing, for one already ended, as on a retry; a subscription that is not the owner's throws `BillingError` with status 404. `end_reason` is null on every subscription `end` did not end, a customer's own cancellation included, so an application classifies an ending by it, never by Stripe's `cancellation_details.comment`, which a customer can write in the portal. A crash between Stripe's cancellation and the commit loses the reason, and the subscription still ends.

### Managed Payments

`managedPayments: true` sets `managed_payments: { enabled: true }` on every Checkout Session, making Stripe the merchant of record; the installed Stripe SDK types that parameter at `STRIPE_API_VERSION`. Checkout still sends `payment_method_collection: 'always'` and `allowed_payment_method_types: ['card']`, and the trial parameters when a trial applies. StripeDev records the parameter but does not model Managed Payments, so confirm in a Stripe sandbox that your account accepts that combination before going live. Changing the flag while a Checkout creation is still retryable changes its idempotent parameters, so Stripe rejects that retry.

### Stripe Tax

`automaticTax: true` sets `automatic_tax: { enabled: true }` on every Checkout Session, so Stripe Tax calculates tax on the first payment and on the subscription's renewals. pgstencil creates each customer without an address, which Stripe refuses for automatic tax, so the session also sends `customer_update: { address: 'auto' }`: Checkout collects the address tax needs (`billing_address_collection` stays Stripe's default `auto`) and saves it on the customer for renewals. Card collection and trial parameters are unchanged. The constructor refuses `automaticTax` together with `managedPayments`, because Stripe rejects `automatic_tax` on a Managed Payments session, which calculates tax itself. Tax registrations, product tax codes and Price tax behavior are Stripe account settings. StripeDev records the parameters and, like Stripe, rejects automatic tax for a customer without an address unless the session saves one, but it calculates no tax; confirm real amounts in a Stripe sandbox before going live. Changing the flag while a Checkout creation is still retryable changes its idempotent parameters, so Stripe rejects that retry.

## Production Stripe setup

Create the product and one recurring Price per configured Price ID in the appropriate Stripe account. Configure the customer portal for payment-method updates, invoices and cancellation at period end. If you enable plan switching in the portal, explicitly choose and test its proration/effective-date behavior in your Stripe sandbox; the package does not silently choose that policy for you. Restrict the portal to the application's allowlisted prices.

Configure a webhook endpoint at an API version `verifyWebhook` accepts: the `endive` major release, from `EARLIEST_STRIPE_API_VERSION` (`2026-10-28.endive`) on. The installed SDK's `STRIPE_API_VERSION` is always one, so the simplest choice is `stripe.webhookEndpoints.create({ url, enabled_events, api_version: STRIPE_API_VERSION })`, or that version in the Dashboard; `acceptsStripeApiVersion(version)` tells an application whether an existing endpoint's version is accepted. Stripe cannot change an existing endpoint's version, so another version means another endpoint, with its own signing secret; see [Moving to a new Stripe API version](#moving-to-a-new-stripe-api-version). Send `customer.subscription.*`, `checkout.session.*`, and `invoice.*` events to your adapter, and `charge.dispute.*` when the application acts on disputes. The example endpoint is `POST /api/stripe/webhook`. Preserve the raw body, forward `Stripe-Signature`, enforce a body limit, and return 2xx only after `billing.webhook()` completes. The SDK checks signatures and a 300-second tolerance between the delivery's signed timestamp and the injected clock. Stripe signs each delivery attempt when it sends it, so a retry hours later verifies, and the event ledger makes it a no-op once processed; a captured delivery replayed later does not verify; the service also rejects unexpected API versions, test/live modes and Connect account events. Stripe Connect is outside this package's scope.

An application that reads an event before processing it calls `verifyWebhook(body, signature)` once and passes the returned event to `webhook(event, apply)`; `webhook` accepts only an event that `verifyWebhook` on the same `Billing` returned, never a parsed body.

Events are processed under database locks and a durable event ledger. Duplicate and reordered notifications retrieve the current subscription list after acquiring the owner lock; event timestamps are not used for ordering. An upstream error rolls back synchronization and leaves a retryable failed ledger entry. Alert on failed events and reconciliation errors. Reconciliation reads every page of a customer's subscriptions, ended ones included, so the list it applies is always complete.

Customer and Checkout creation save their idempotency keys before calling Stripe. Repeated requests use the same parameters. Ambiguous creations older than 23 hours fail closed: inspect the stored key/customer/operation metadata in Stripe, restore the confirmed customer/session mapping, then retry. Do not erase the key and create another chargeable operation blindly. Retain the operation records for audit.

`pruneEvents({ olderThanDays })` trims the event ledger from a scheduled job: it deletes events processed more than `olderThanDays` days (an integer from 30 to 3650) before the injected clock and returns how many it deleted. An event that was never processed, a failed one included, is always kept. The ledger is what makes a redelivery a no-op, so a pruned event that reaches `webhook` again is processed again, its resync and `apply` included. Stripe retries a delivery for up to three days, which the 30-day floor covers with a wide margin; an event resent by hand later, from the Dashboard or the CLI, would apply again, so keep `apply` idempotent if you resend old events.

`webhook(body, signature, apply)` optionally joins application database fulfillment to the same event transaction. The callback receives the verified event, the Kysely transaction, and a context read after the event's resync: `ownerId`, the billing owner the event names, else null — through its `customer`, or for a `charge.dispute.*` event, which names only its charge, through that charge's customer, retrieved from Stripe inside the transaction — and for a `customer.subscription.*` event `subscription`, that subscription's synchronized row with its `end_reason`, else null. Use explicit application schemas. A failed callback rolls back both billing and application writes, and remains retryable. Keep external side effects out of this callback or persist an outbox record instead. StripeDev also supports one-time payment completion for consumer purchase tests.

## Moving to a new Stripe API version

> Not yet exercised end to end. These steps follow from the code and the SDK; no deployment has run them against Stripe.

Stripe releases an API version every month and a major release, named after the dot, twice a year. Only a major release breaks compatibility: within one, a later version adds fields and changes none ([Stripe's versioning](https://docs.stripe.com/api/versioning)). Each `stripe` minor release pins the month's version, so `STRIPE_API_VERSION` moves with it: 23.0 pins `2026-09-30.endive`, 23.1 `2026-10-28.endive`, 23.2 `2026-11-18.endive`.

`verifyWebhook` accepts every version of the `endive` major release from `EARLIEST_STRIPE_API_VERSION` (`2026-10-28.endive`) on, whatever the installed SDK pins. A `stripe` minor or patch release is therefore a routine update: the requests the SDK sends move to the new month's version, which breaks nothing, and the webhook endpoint stays where it is. Keep `stripe` current within its major for its fixes.

An endpoint moves only when a pgstencil release moves to another major release or raises `EARLIEST_STRIPE_API_VERSION` above the endpoint's version, which its changelog records as a breaking change. An application may also move an endpoint to a later version of the same major release whenever it likes, for fields pgstencil does not read. For either move:

1. Read the SDK changelog and Stripe's API changelog for every version in between, then run the application's tests against StripeDev with the new SDK. StripeDev signs events at the installed SDK's version, so check the endpoint's version with `acceptsStripeApiVersion` as well.
2. Before the first instance of the new release starts, create a second webhook endpoint at the new version, for the same events, preferably at a URL path only the new release serves. Give the new release that endpoint's signing secret as `webhookSecret`.
3. Deploy. Each event created from now on reaches both endpoints with the same event ID. An instance verifies only its own endpoint's deliveries, by their signing secret, and answers 400 to the other's, which Stripe retries. The `events` ledger applies each event once, whichever copy lands first, and `apply` sees the payload at the version of the release that applied it.
4. An event created before step 2 reaches only the old endpoint, so let the old endpoint drain its pending deliveries before the last old instance stops; creating the new endpoint well before the deploy leaves little to drain. After that, disable the old endpoint: its remaining deliveries, which new instances refuse, duplicate the new endpoint's.
5. Reconcile every billing owner once with `reconcileAll()`, to repair anything a refused or abandoned delivery left behind; each owner it reports changed is an event that was lost. `reconcileStale` alone does not cover it (see [Access in SQL](#access-in-sql)).

A Checkout creation whose response was lost just before the deploy is retried with the new release's parameters under its saved idempotency key, which Stripe refuses when the parameters changed (moving to stripe 23 replaced `payment_method_types` with `allowed_payment_method_types`); repair that owner as for any ambiguous creation, above.

## Testing

`pnpm test tests/integration/billing.test.ts tests/integration/billing-security.test.ts tests/integration/billing-http.test.ts` uses real Postgres, the real Stripe SDK, and a local HTTP simulator. It covers required-card trial enrollment, exact expiry, paid renewal, failed payment/recovery, cancellation, no repeated trial, monthly/yearly price selection, a founding ladder with no trial, retired Prices, plan-name validation, purchase counts, concurrent creation, lost responses, expired Checkout, owner authorization, exact-origin checks, signatures, duplicates, ordering, webhook retries, paginated reconciliation and ledger pruning. `tests/integration/billing-workers.test.ts` runs checkout, Web Crypto webhook verification, status and purchase counts inside workerd. Snapshots cover database state, the status JSON and outgoing Stripe requests; the auth tests cover deterministic cookies and email.

`createStripeDev(time, random, statePath?, { recurring })` provides `prices` (`price_dev_monthly` and `price_dev_yearly`); `recurring` adds Price IDs with a `'month'` or `'year'` interval, and subscription Checkout rejects any other Price. It also provides `completeCheckout`, `transition` (`renew`, `payment-failed`, `cancel`, `cancel-at-period-end`, `portal-cancel`, `pause`, `resume`), `dispute(customer, status?)` (a charge and its `charge.dispute.created` event), `signed`, `deliver`, and `failNext`. Advancing DevTime alone does not run Stripe jobs: explicitly trigger the relevant transition, then deliver its signed event. The `cancel` transition, like the SDK's `subscriptions.cancel` that `end` calls, ends a subscription immediately and emits `customer.subscription.deleted`; `pause` sets `status: 'paused'` with `status_details.paused` (reason `pause_requested`) and `resume` makes it `active` with a new period starting now, each emitting `customer.subscription.updated` and then `.paused` or `.resumed`. Listing subscriptions honours `limit` and `starting_after` and reports `has_more` as Stripe does. StripeDev's objects carry the fields pgstencil reads and the fields the endive API versions added to them, not Stripe's full objects: no invoices, payments, refunds, `previous_attributes`, or pause endpoint, and Checkout creation refuses `payment_method_types` as the endive versions do. The hosted Checkout and portal UI in production, real card validation, Stripe's own trial jobs, taxes and portal configuration still require an opt-in Stripe sandbox smoke test with real test credentials. No such credentials are required by the ordinary suite, and no live billing has been changed.
