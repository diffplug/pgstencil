import { expect, test } from 'vitest';
import {
  acceptsStripeApiVersion,
  EARLIEST_STRIPE_API_VERSION,
  STRIPE_API_VERSION,
} from '../../packages/stripe/src/index.ts';

test('webhook API versions: one major release, from the earliest version on, and the installed SDK inside it', () => {
  expect(EARLIEST_STRIPE_API_VERSION).toBe('2026-10-28.endive');
  for (const accepted of [
    '2026-10-28.endive',
    '2026-10-29.endive',
    '2026-11-18.endive',
    '2027-02-24.endive',
  ])
    expect(acceptsStripeApiVersion(accepted), accepted).toBe(true);
  for (const refused of [
    '2026-10-27.endive',
    '2026-09-30.endive',
    '2026-08-26.dahlia',
    '2026-11-18.dahlia',
    '2027-03-31.zinnia',
    '2026-11-18.Endive',
    '2026-11-18.endive ',
    ' 2026-11-18.endive',
    '2026-11-18',
    'endive',
    '2026-11-18.endive.extra',
    '',
    null,
    undefined,
    20261118,
  ])
    expect(acceptsStripeApiVersion(refused), String(refused)).toBe(false);
  // A stripe SDK outside the accepted major release would refuse its own
  // StripeDev events; moving the peer range to one is a deliberate change of
  // EARLIEST_STRIPE_API_VERSION (BILLING.md, Moving to a new Stripe API version).
  expect(acceptsStripeApiVersion(STRIPE_API_VERSION), STRIPE_API_VERSION).toBe(
    true,
  );
});
