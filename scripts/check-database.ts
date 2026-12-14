import setup from './test-services.ts';

// Only the disposable schema/type commands use this entry point.
const teardown = setup();
try {
  await import('../packages/pgstencil/src/cli.ts');
} finally {
  await teardown();
}
