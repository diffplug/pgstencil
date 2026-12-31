import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  abandonedProjects,
  recordCheckout,
  removeAbandoned,
} from '../../packages/pgstencil/src/abandoned.ts';
import {
  allocateDatabase,
  prepareTemplate,
  queryDatabase,
} from '../../packages/pgstencil/src/database.ts';
import { servicePaths } from '../../packages/pgstencil/src/paths.ts';

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8' }).trim();
const longAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);

test('a deleted checkout loses its volume while live, recent, removable and unverifiable ones keep theirs', async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'pgstencil-abandoned-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const records = join(directory, 'records');
  const project = (root: string) => servicePaths(root).projectName;
  const age = (name: string) => utimes(join(records, name), longAgo, longAgo);

  const live = join(directory, 'live');
  await mkdir(live);
  const deleted = join(directory, 'deleted');
  const recent = join(directory, 'recent');
  const unplugged = `/Volumes/${randomBytes(8).toString('hex')}/app`;
  for (const root of [live, deleted, recent, unplugged])
    await recordCheckout(root, records);
  for (const root of [live, deleted, unplugged]) await age(project(root));
  await writeFile(join(records, 'pgstencil-000000000000'), deleted);
  await age('pgstencil-000000000000');
  expect(await abandonedProjects(records)).toEqual([project(deleted)]);

  // Only a volume is left once a stack has been stopped.
  const volumes = [deleted, recent].map((root) => `${project(root)}_data`);
  onTestFinished(() => void docker('volume', 'rm', '-f', ...volumes));
  for (const root of [deleted, recent])
    docker(
      'volume',
      'create',
      '--label',
      `com.docker.compose.project=${project(root)}`,
      `${project(root)}_data`,
    );
  await removeAbandoned(live, records);
  const left = docker('volume', 'ls', '-q').split('\n');
  expect(left).not.toContain(volumes[0]);
  expect(left).toContain(volumes[1]);
  expect(await readdir(records)).not.toContain(project(deleted));
  expect(await readdir(records)).toContain(project(recent));
});

test('idle templates are dropped with their clones unless a lease is open', async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), 'pgstencil-idle-'));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = async (name: string) => {
    const path = join(directory, name);
    await mkdir(path);
    await writeFile(
      join(path, '001_table.sql'),
      `-- Up Migration\nCREATE TABLE ${name} (id int);\n-- Down Migration\nDROP TABLE ${name};\n`,
    );
    return path;
  };
  const lease = await allocateDatabase(await source('idle'));
  const { services } = await prepareTemplate(await source('fresh'));
  const databases = async () =>
    (
      await queryDatabase<{ datname: string }>(
        services.postgresUrl,
        'SELECT datname FROM pg_database WHERE strpos(datname, $1) > 0',
        [lease.hash],
      )
    ).length;
  const expire = () =>
    queryDatabase(
      services.postgresUrl,
      "UPDATE pgstencil_ready_templates SET used_at=now() - interval '2 hours' WHERE hash=$1",
      [lease.hash],
    );

  await expire();
  await prepareTemplate(await source('second'));
  expect(await databases()).toBeGreaterThan(1);

  await lease.close();
  await expire();
  // IntegreSQL recreates the released clone in the background, so one can
  // appear just after a sweep; the next sweep removes it.
  let sweep = 0;
  await expect
    .poll(
      async () => {
        await prepareTemplate(await source(`later_${sweep++}`));
        return databases();
      },
      { timeout: 20_000, interval: 250 },
    )
    .toBe(0);

  const rebuilt = await allocateDatabase(join(directory, 'idle'));
  onTestFinished(() => rebuilt.close());
  expect(rebuilt.hash).toBe(lease.hash);
  expect(await queryDatabase(rebuilt.url, 'SELECT * FROM idle')).toEqual([]);
});
