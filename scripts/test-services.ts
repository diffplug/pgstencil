import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Vitest runs this once in the coordinator. Worker exits (including the
// independent Node processes the tests fork) must never take down a sibling.
export default function setup() {
  const run = randomBytes(16).toString('hex');
  const previous = process.env.PGSTENCIL_TEST_RUN;
  process.env.PGSTENCIL_TEST_RUN = run;
  // parallel.test.ts holds 20 databases at once, beside three other workers.
  process.env.PGSTENCIL_POOL_SIZE ??= '32';
  return async () => {
    if (previous === undefined) delete process.env.PGSTENCIL_TEST_RUN;
    else process.env.PGSTENCIL_TEST_RUN = previous;

    // Defer paths so the CLI can load its --env-file and the run id before
    // resolving the project. Always clean the id we minted, never an input.
    const { projectRoot, composeFile, servicePaths } =
      await import('../packages/pgstencil/src/paths.ts');
    const { projectName, stateDirectory } = servicePaths(projectRoot, run);
    // The first allocation creates the lock directory before Compose up.
    // Unit-only runs need no Docker, and a partial start still gets cleaned.
    if (!existsSync(stateDirectory)) return;
    await exec(
      'docker',
      ['compose', '-p', projectName, '-f', composeFile, 'down', '--volumes'],
      { cwd: projectRoot },
    );
    await rm(stateDirectory, { recursive: true, force: true });
  };
}
