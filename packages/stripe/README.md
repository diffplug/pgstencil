# @pgstencil/stripe

Stripe SaaS subscriptions with named plans, optional card-required trials, durable webhooks, and a local payment simulator for pgstencil.

> **Built for our own applications.** pgstencil is developed alongside DiffPlug's products and published so they can share it. It is 0.x: a minor release may break compatibility, and there is no support promise.

```sh
pnpm add @pgstencil/stripe pgstencil kysely stripe@^23.1.0
```

The packages after the first are peer dependencies: your application owns their versions and shares one copy with pgstencil. See [PACKAGES.md](https://github.com/diffplug/pgstencil/blob/main/PACKAGES.md) for usage and the dependency policy, and [SECURITY.md](https://github.com/diffplug/pgstencil/blob/main/SECURITY.md) for the audited security rules. Source: [diffplug/pgstencil](https://github.com/diffplug/pgstencil).

It peers on `stripe` 23. Webhooks are accepted at any version of Stripe's `endive` major release from `EARLIEST_STRIPE_API_VERSION` (`2026-10-28.endive`) on, so a `stripe` minor or patch release, which moves the SDK's own `STRIPE_API_VERSION` within that release, is a routine update and the webhook endpoint stays where it is. See [Moving to a new Stripe API version](https://github.com/diffplug/pgstencil/blob/main/BILLING.md#moving-to-a-new-stripe-api-version) for when an endpoint must move.
