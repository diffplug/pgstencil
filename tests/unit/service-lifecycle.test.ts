import { test, expect } from 'vitest';
import { join } from 'node:path';
import {
  servicePaths,
  projectName,
  projectRoot,
  stateDirectory,
} from '../../packages/pgstencil/src/paths.ts';

test('each test run isolates both Compose and the cached ports from development and other runs', () => {
  const run = process.env.PGSTENCIL_TEST_RUN;
  expect(run).toMatch(/^[a-f0-9]{32}$/);
  const dev = servicePaths(projectRoot);
  expect(dev.projectName).toMatch(/^pgstencil-[a-f0-9]{12}$/);
  expect(dev.stateDirectory).toBe(join(projectRoot, '.pgstencil'));
  expect(projectName).toBe(`${dev.projectName}-test-${run}`);
  expect(stateDirectory).toBe(join(dev.stateDirectory, run!));
  const other = servicePaths(projectRoot, 'a'.repeat(32));
  expect(other.projectName).not.toBe(projectName);
  expect(other.stateDirectory).not.toBe(stateDirectory);
  expect(servicePaths('/other', run).projectName).not.toBe(projectName);
  expect(() => servicePaths(projectRoot, '../../outside')).toThrow(
    'Invalid PGSTENCIL_TEST_RUN',
  );
});
