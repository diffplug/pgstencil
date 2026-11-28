import { expect, test } from 'vitest';
import {
  STRIPE_API_RELEASE,
  STRIPE_API_VERSION,
} from '../../packages/stripe/src/index.ts';

test('webhooks accept the endive major release, and the installed SDK is inside it', () => {
  expect(STRIPE_API_RELEASE).toBe('endive');
  // A stripe SDK in another major release would refuse its own StripeDev
  // events; moving the peer range to one moves STRIPE_API_RELEASE with it
  // (BILLING.md, Moving to a new Stripe API version).
  expect(STRIPE_API_VERSION).toMatch(/\.endive$/);
});
