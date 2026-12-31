import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import type { StartedDockerComposeEnvironment } from 'testcontainers';
import pg from 'pg';
import { queryDatabase, withClient } from './postgres.ts';
export { connectDatabase, queryDatabase, withClient } from './postgres.ts';
import { migrate, migrationFingerprint, readMigrations } from './migrations.ts';
import { withProcessLock } from './lock.ts';
import { importPeer } from './peer.ts';
import { removeAbandoned } from './abandoned.ts';
import {
  composeFile,
  projectName,
  projectRoot,
  stateDirectory,
  defaultMigrations,
} from './paths.ts';
export {
  appliedMigrations,
  migrate,
  migrationFingerprint,
  readMigrations,
  validateMigrations,
} from './migrations.ts';
export {
  composeFile,
  projectName,
  projectRoot,
  stateDirectory,
  defaultMigrations,
  projectConfig,
  parseConfig,
  readConfig,
  configFileName,
  type ProjectConfig,
  type TypesTarget,
} from './paths.ts';
export interface Services {
  project: string;
  postgresUrl: string;
  integresqlUrl: string;
  postgresContainer: string;
}
export interface DatabaseConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
}
interface DatabaseHandle {
  database: { config: DatabaseConfig };
}
interface Allocation extends DatabaseHandle {
  id: number;
}
export const developmentDatabaseName = 'pgstencil_dev';
/** IntegreSQL has no health endpoint; an unknown template answers 404 once it is up. */
const READINESS_PATH = '/templates/pgstencil-readiness/tests';
let servicesPromise: Promise<Services> | undefined;
let environment: StartedDockerComposeEnvironment | undefined;
export function ensureServices(): Promise<Services> {
  servicesPromise ??= withProcessLock(
    join(stateDirectory, 'services.lock'),
    async () => {
      // Loaded even when reattaching, so a missing peer fails the same way every run.
      const { DockerComposeEnvironment, Wait } = await importPeer(
        'testcontainers',
        'pgstencil/database',
        () => import('testcontainers'),
      );
      // A disposable test run is removed by the coordinator that started it.
      if (process.env.PGSTENCIL_TEST_RUN === undefined)
        await removeAbandoned(projectRoot);
      const statePath = join(stateDirectory, 'services.json');
      try {
        const state = JSON.parse(await readFile(statePath, 'utf8')) as Services;
        // Independent probes: check both services at once, not one after the other.
        const [, response] = await Promise.all([
          withClient(state.postgresUrl, (client) => client.query('SELECT 1'), {
            connectionTimeoutMillis: 1000,
          }),
          fetch(`${state.integresqlUrl}/api/v1${READINESS_PATH}`, {
            signal: AbortSignal.timeout(1000),
          }),
        ]);
        if (response.status === 404) return state;
      } catch {
        /* Stale or absent state: reattach/start through Compose. */
      }
      environment = await new DockerComposeEnvironment(
        dirname(composeFile),
        basename(composeFile),
      )
        .withAutoCleanup(false)
        .withNoRecreate()
        .withProjectName(projectName)
        .withStartupTimeout(120_000)
        .withWaitStrategy('postgres-1', Wait.forHealthCheck())
        .withWaitStrategy(
          'integresql-1',
          Wait.forHttp(`/api/v1${READINESS_PATH}`, 5000).forStatusCode(404),
        )
        .up();
      const postgres = environment.getContainer('postgres-1');
      const integre = environment.getContainer('integresql-1');
      const state: Services = {
        project: projectName,
        postgresUrl: `postgresql://pgstencil:pgstencil-local-only@${postgres.getHost()}:${postgres.getMappedPort(5432)}/postgres`,
        integresqlUrl: `http://${integre.getHost()}:${integre.getMappedPort(5000)}`,
        postgresContainer: postgres.getId(),
      };
      await mkdir(stateDirectory, { recursive: true });
      await writeFile(statePath, JSON.stringify(state), { mode: 0o600 });
      return state;
    },
  ).catch((error) => {
    servicesPromise = undefined;
    throw error;
  });
  return servicesPromise;
}
/** Issues one IntegreSQL API call; `path` is relative to /api/v1. */
export async function api(
  services: Services,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<Response> {
  return fetch(`${services.integresqlUrl}/api/v1${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(60_000),
  });
}
export async function requireOk(response: Response): Promise<void> {
  if (!response.ok)
    throw new Error(`IntegreSQL ${response.status}: ${await response.text()}`);
}
function hostUrl(services: Services, database: string): string {
  const url = new URL(services.postgresUrl);
  url.pathname = `/${database}`;
  return url.toString();
}
let composeSource: Promise<string> | undefined;
/** Each template keeps a full pool of clones at about 8 MB each; rebuilding takes seconds. */
const TEMPLATE_IDLE = '1 hour';
let swept = false;
/**
 * Drops the templates and clones of fingerprints nobody has used for a while,
 * which every migration edit or branch switch leaves behind.
 */
async function dropIdleTemplates(
  services: Services,
  admin: pg.Client,
): Promise<void> {
  // A fingerprint without a ready row is either being initialized, which its
  // lock shows, or was abandoned part way.
  const idle = `
    SELECT hash
    FROM (
      SELECT datname, substring(datname from '^integresql_(?:template|test)_([0-9a-f]{32})(?:_[0-9]+)?$') AS hash
      FROM pg_database
    ) AS found
    WHERE hash IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM pgstencil_ready_templates AS ready
        WHERE ready.hash = found.hash AND ready.used_at > now() - interval '${TEMPLATE_IDLE}')
    GROUP BY hash
    HAVING NOT EXISTS (
      SELECT 1 FROM pg_stat_activity WHERE datname = ANY(array_agg(found.datname)))`;
  for (const { hash } of (await admin.query<{ hash: string }>(idle)).rows) {
    const key = `pgstencil-template-${hash}`;
    const lock = await admin.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock(hashtext($1)) AS locked',
      [key],
    );
    if (!lock.rows[0]!.locked) continue;
    try {
      // Someone may have used it before the lock was ours.
      const still = await admin.query(
        `SELECT * FROM (${idle}) AS idle WHERE hash=$1`,
        [hash],
      );
      if (!still.rows.length) continue;
      await admin.query('DELETE FROM pgstencil_ready_templates WHERE hash=$1', [
        hash,
      ]);
      // IntegreSQL forgets its templates on restart, so a 404 is expected and
      // the databases it no longer knows are dropped directly.
      const response = await api(services, `/templates/${hash}`, 'DELETE');
      if (response.status !== 404) await requireOk(response);
      // Listed only now: IntegreSQL may have been finishing a clone until then.
      const left = await admin.query<{ datname: string }>(
        "SELECT datname FROM pg_database WHERE datname ~ ('^integresql_(template|test)_' || $1 || '(_[0-9]+)?$')",
        [hash],
      );
      for (const { datname } of left.rows)
        await admin.query(
          `DROP DATABASE IF EXISTS ${pg.escapeIdentifier(datname)}`,
        );
    } finally {
      await admin.query('SELECT pg_advisory_unlock(hashtext($1))', [key]);
    }
  }
}
/** Makes `hash` ready under its lock; true when it had to be built. */
async function initializeTemplate(
  services: Services,
  admin: pg.Client,
  hash: string,
  files: Awaited<ReturnType<typeof readMigrations>>,
): Promise<boolean> {
  let response = await api(services, '/templates', 'POST', { hash });
  if (response.status === 423) {
    const ready = await admin.query(
      'SELECT hash FROM pgstencil_ready_templates WHERE hash=$1',
      [hash],
    );
    if (ready.rowCount) {
      await requireOk(await api(services, `/templates/${hash}`, 'PUT'));
      return false;
    }
    await requireOk(await api(services, `/templates/${hash}`, 'DELETE'));
    response = await api(services, '/templates', 'POST', { hash });
  }
  await admin.query('DELETE FROM pgstencil_ready_templates WHERE hash=$1', [
    hash,
  ]);
  await requireOk(response);
  const template = (await response.json()) as DatabaseHandle;
  try {
    await migrate(hostUrl(services, template.database.config.database), files);
    await admin.query(
      'INSERT INTO pgstencil_ready_templates (hash) VALUES ($1) ON CONFLICT DO NOTHING',
      [hash],
    );
    await requireOk(await api(services, `/templates/${hash}`, 'PUT'));
  } catch (error) {
    await api(services, `/templates/${hash}`, 'DELETE').catch(() => {});
    throw error;
  }
  return true;
}
export async function prepareTemplate(
  directory: string | readonly string[] = defaultMigrations,
): Promise<{ services: Services; hash: string }> {
  // Independent reads; vitest reruns the process when either input changes.
  const [services, files, compose] = await Promise.all([
    ensureServices(),
    readMigrations(directory),
    (composeSource ??= readFile(composeFile, 'utf8')),
  ]);
  const hash = migrationFingerprint(files, compose).slice(0, 32);
  // A PG session lock also releases on process death, allowing safe recovery of an unfinished initializer.
  const admin = new pg.Client({ connectionString: services.postgresUrl });
  await admin.connect();
  try {
    await admin.query('SELECT pg_advisory_lock(hashtext($1))', [
      `pgstencil-template-${hash}`,
    ]);
    // Different migration fingerprints can initialize concurrently. Serialize
    // the catalog DDL as well: IF NOT EXISTS alone is not a concurrency lock.
    await admin.query('BEGIN');
    await admin.query(
      "SELECT pg_advisory_xact_lock(hashtext('pgstencil-catalog'))",
    );
    await admin.query(
      'CREATE TABLE IF NOT EXISTS pgstencil_ready_templates (hash text PRIMARY KEY)',
    );
    // Added after the table shipped; existing rows count as used just now.
    await admin.query(
      'ALTER TABLE pgstencil_ready_templates ADD COLUMN IF NOT EXISTS used_at timestamptz NOT NULL DEFAULT now()',
    );
    await admin.query('COMMIT');
    const created = await initializeTemplate(services, admin, hash, files);
    await admin.query(
      'UPDATE pgstencil_ready_templates SET used_at=now() WHERE hash=$1',
      [hash],
    );
    if (created || !swept) {
      swept = true;
      // Housekeeping never fails the caller; the next process tries again.
      await dropIdleTemplates(services, admin).catch(() => {});
    }
  } finally {
    await admin.end();
  }
  return { services, hash };
}
export async function allocateDatabase(
  directory: string | readonly string[] = defaultMigrations,
): Promise<DatabaseLease> {
  const { services, hash } = await prepareTemplate(directory);
  const response = await api(services, `/templates/${hash}/tests`);
  if (!response.ok)
    throw new Error(
      `No test database became free (IntegreSQL ${response.status}: ${await response.text()}). If more are open at once than the pool holds, close some or raise PGSTENCIL_POOL_SIZE, then run \`pgstencil stop\` to apply it`,
    );
  const allocation = (await response.json()) as Allocation;
  const url = hostUrl(services, allocation.database.config.database);
  const lifetime = new pg.Client({ connectionString: url });
  await lifetime.connect();
  let closed = false;
  return {
    url,
    name: allocation.database.config.database,
    hash,
    id: allocation.id,
    async close() {
      if (closed) return;
      closed = true;
      await lifetime.end();
      const recreated = await api(
        services,
        `/templates/${hash}/tests/${allocation.id}/recreate`,
        'POST',
      );
      // An idle template can be dropped once this lease disconnects.
      if (recreated.status !== 404) await requireOk(recreated);
    },
  };
}
export interface DatabaseLease {
  url: string;
  name: string;
  hash: string;
  id: number;
  close(): Promise<void>;
}
export async function developmentDatabase(
  applyMigrations = true,
  directory: string | readonly string[] = defaultMigrations,
): Promise<string> {
  const services = await ensureServices();
  await withProcessLock(join(stateDirectory, 'dev-db.lock'), async () => {
    await withClient(services.postgresUrl, async (client) => {
      const found = await client.query(
        'SELECT 1 FROM pg_database WHERE datname=$1',
        [developmentDatabaseName],
      );
      if (!found.rows.length)
        await client.query(`CREATE DATABASE ${developmentDatabaseName}`);
    });
  });
  const url = hostUrl(services, developmentDatabaseName);
  if (applyMigrations) await migrate(url, await readMigrations(directory));
  return url;
}
/** Databases pgstencil owns that currently have client connections. */
export async function activeDatabases(services: Services): Promise<string[]> {
  const rows = await queryDatabase<{ datname: string }>(
    services.postgresUrl,
    "SELECT datname FROM pg_stat_activity WHERE datname <> 'postgres' AND backend_type='client backend' AND (datname LIKE 'integresql_%' OR datname=$1)",
    [developmentDatabaseName],
  );
  return rows.map((row) => row.datname);
}
/** Drops every IntegreSQL template together with pgstencil's record of them. */
export async function clearTemplates(services: Services): Promise<void> {
  await requireOk(await api(services, '/admin/templates', 'DELETE'));
  await queryDatabase(
    services.postgresUrl,
    'TRUNCATE pgstencil_ready_templates',
  );
}
