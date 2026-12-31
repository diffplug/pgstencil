import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { servicePaths } from './paths.ts';

const exec = promisify(execFile);
/** A checkout used this recently keeps its services even if its path is gone. */
const GRACE_MS = 24 * 60 * 60 * 1000;
/** A path here can be missing because a disk is unplugged, not deleted. */
const REMOVABLE = /^\/(Volumes|media|mnt|run\/media)\//;

/**
 * One file per checkout, named by its Compose project and holding its path; the
 * modification time is its last use. Docker itself cannot answer "is this
 * checkout gone?": a stopped stack is only a volume, and a daemon shared with a
 * container or another machine lists stacks whose paths never existed here.
 */
export const checkoutRecords = join(
  process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
  'pgstencil',
  'checkouts',
);

export async function recordCheckout(
  root: string,
  records = checkoutRecords,
): Promise<void> {
  await mkdir(records, { recursive: true });
  await writeFile(join(records, servicePaths(root).projectName), root, {
    mode: 0o600,
  });
}

/** Compose projects recorded here whose checkout has been deleted. */
export async function abandonedProjects(
  records = checkoutRecords,
  now = Date.now(),
): Promise<string[]> {
  const abandoned: string[] = [];
  for (const project of await readdir(records)) {
    const path = join(records, project);
    const root = await readFile(path, 'utf8').catch(() => '');
    // The name is a hash of the path, so a damaged record never matches.
    if (!root || servicePaths(root).projectName !== project) continue;
    if (existsSync(root) || REMOVABLE.test(root)) continue;
    const used = await stat(path).catch(() => undefined);
    if (used && now - used.mtimeMs > GRACE_MS) abandoned.push(project);
  }
  return abandoned;
}

/** Removes everything Compose created for `project`, running or not. */
export async function removeProject(project: string): Promise<void> {
  const docker = async (...args: string[]) =>
    (await exec('docker', args, { timeout: 30_000 })).stdout
      .split('\n')
      .filter(Boolean);
  // `compose down` finds no volumes once a stack's containers are gone.
  const filter = ['--filter', `label=com.docker.compose.project=${project}`];
  const containers = await docker('ps', '-aq', ...filter);
  if (containers.length) await docker('rm', '-f', '-v', ...containers);
  const volumes = await docker('volume', 'ls', '-q', ...filter);
  if (volumes.length) await docker('volume', 'rm', '-f', ...volumes);
  const networks = await docker('network', 'ls', '-q', ...filter);
  if (networks.length) await docker('network', 'rm', ...networks);
}

/**
 * Records this checkout and removes the services of deleted ones. Housekeeping
 * must not fail the caller: a record outlives a failed removal, so the next use
 * of pgstencil retries it.
 */
export async function removeAbandoned(
  root: string,
  records = checkoutRecords,
): Promise<void> {
  try {
    await recordCheckout(root, records);
    for (const project of await abandonedProjects(records)) {
      await removeProject(project);
      await rm(join(records, project), { force: true });
    }
  } catch {
    /* Retried on the next use. */
  }
}
