#!/usr/bin/env node
/**
 * Print an audit report with what did not pass ahead of what did. The auditor
 * appends as it goes, so its report opens with every passing check, and
 * `clamp-issue-body.mjs` keeps the head: one FAIL was once filed with its only
 * finding cut off. Nothing is dropped or reworded; the checks that did not pass
 * are repeated first and the whole list of checks moves last. Called by
 * `.github/workflows/security-audit.yml` -> "Surface result, file or close
 * issue".
 *
 * Usage: node scripts/audit-findings-first.mjs <report>
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The headings and the line shape `.github/audit/_preamble.md` asks for. */
const RESULTS = '### FAIL IF results';
const NOT_PASSED = /^\s*- .* — \**(?:FAIL|UNVERIFIABLE)\b/;

export function findingsFirst(report) {
  const [head, ...sections] = report.split(/^(?=### )/m);
  const at = sections.findIndex((section) => section.startsWith(RESULTS));
  if (at < 0) return report;
  const [results] = sections.splice(at, 1);
  const failed = results.split('\n').filter((line) => NOT_PASSED.test(line));
  if (failed.length > 0)
    sections.unshift(`### Checks that did not pass\n\n${failed.join('\n')}\n`);
  return [head, ...sections, results]
    .map((part) => part.trimEnd())
    .filter(Boolean)
    .join('\n\n')
    .concat('\n');
}

// Only when run as the CLI, so the tests can import the pure function.
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (!process.argv[2]) {
    console.error('usage: audit-findings-first.mjs <report>');
    process.exit(2);
  }
  process.stdout.write(findingsFirst(readFileSync(process.argv[2], 'utf8')));
}
