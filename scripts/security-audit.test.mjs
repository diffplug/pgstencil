/**
 * Pins the security audit's reporting grammar and its redactor by executing the
 * shipped shell, not a copy of it. See `.github/workflows/security-audit.yml`
 * and `SECURITY.md` -> "Continuous checks".
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { findingsFirst } from './audit-findings-first.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const workflow = readFileSync(
  join(repo, '.github/workflows/security-audit.yml'),
  'utf8',
);

/** The one literal every reader waits for. The producer copy in
 * `.github/audit/_preamble.md` is pinned against it below. */
const SENTINEL = '<!-- END OF REPORT -->';

/** The index of the step named `stepName`, and the column its `- ` sits in. */
function findStep(lines, stepName) {
  const at = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  if (at < 0) throw new Error(`missing workflow step: ${stepName}`);
  return { at, indent: lines[at].indexOf('- ') };
}

/**
 * The lines of the block scalar introduced by `key` inside the named step,
 * dedented. Scanned by indentation rather than matched by a regex, which would
 * run past the end of the block and hand a test the rest of the file. A step
 * that has been renamed, or a key that has moved, must fail loudly here —
 * silently returning the next step's body, or an empty string, would leave a
 * test passing against nothing.
 */
function workflowBlock(source, stepName, key) {
  const lines = source.split('\n');
  const step = findStep(lines, stepName);
  let keyAt = -1;
  for (let i = step.at + 1; i < lines.length; i += 1) {
    if (
      lines[i].trim().startsWith('- ') &&
      lines[i].indexOf('- ') === step.indent
    )
      break;
    if (lines[i].trim() === `${key}: |`) {
      keyAt = i;
      break;
    }
  }
  if (keyAt < 0)
    throw new Error(
      `missing \`${key}: |\` block in workflow step: ${stepName}`,
    );
  const bodyIndent = lines[keyAt].search(/\S/) + 2;
  const body = [];
  for (const line of lines.slice(keyAt + 1)) {
    if (line.trim() !== '' && line.search(/\S/) < bodyIndent) break;
    body.push(line.slice(bodyIndent));
  }
  return body.join('\n');
}

/** The shell body of one workflow step, as shipped. */
const workflowRunBlock = (source, stepName) =>
  workflowBlock(source, stepName, 'run');

/**
 * Every file the archive step publishes, as the redactor must see them. Read
 * from the workflow rather than listed here, so a sink added to the artifact
 * without being added to the redactor fails this suite instead of shipping.
 */
const publishedSinks = workflowBlock(
  workflow,
  'Archive audit transcript',
  'SINKS',
)
  .split('\n')
  .map((line) => line.trim().replace('${{ runner.temp }}/', ''))
  .filter(Boolean);

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const dir = tempDir(t, 'pgstencil-audit-');
  mkdirSync(join(dir, 'bin'));
  mkdirSync(join(dir, 'scripts'));
  for (const script of ['clamp-issue-body', 'audit-findings-first'])
    copyFileSync(
      join(repo, `scripts/${script}.mjs`),
      join(dir, `scripts/${script}.mjs`),
    );
  const env = {
    ...process.env,
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    RUNNER_TEMP: dir,
    GITHUB_REPOSITORY: 'fixture/repo',
    GITHUB_RUN_ID: '123',
    CLAUDE_CODE_OAUTH_TOKEN: 'fixture-oauth-token',
    GH_TOKEN: 'fixture-github-token',
  };
  return { dir, env };
}

function stub(dir, name, source) {
  writeFileSync(join(dir, 'bin', name), `#!${process.execPath}\n${source}\n`, {
    mode: 0o755,
  });
}

/** A stub `gh` that records every call; `openIssue` decides what `issue list` finds. */
function ghStub(dir, openIssue = true) {
  stub(
    dir,
    'gh',
    `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.appendFileSync('gh-calls.jsonl', JSON.stringify(args) + '\\n');
      if (args[0] === 'issue' && args[1] === 'list') process.stdout.write(${openIssue ? "'23\\n'" : "''"});
    `,
  );
}

function ghCalls(dir) {
  const file = join(dir, 'gh-calls.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(JSON.parse);
}

const reporting = workflowRunBlock(
  workflow,
  'Surface result, file or close issue',
);

/** `report: null` means the file is never written at all. */
const cases = [
  {
    name: 'a finished PASS closes the open issues',
    report: `VERDICT: PASS\nEvidence\n\n${SENTINEL}\n`,
    expected: 'PASS',
  },
  // A trailing blank line after the sentinel still ends a finished report; read
  // with an exact `tail -n1` this PASS would be reported as cut off.
  {
    name: 'a trailing blank line still ends a report',
    report: `VERDICT: PASS\nEvidence\n\n${SENTINEL}\n\n\n`,
    expected: 'PASS',
  },
  // Cut off between rewriting the verdict line and writing the sentinel, a run
  // reads as a clean PASS on line 1. Without the sentinel guard that is a green
  // check run over a report that stopped early.
  {
    name: 'PASS without a sentinel is a cut-off audit',
    report: 'VERDICT: PASS\nEvidence\n',
    expected: 'INCONCLUSIVE',
    notes: ['cut off mid-report'],
  },
  {
    name: 'FAIL with an appended explanation is still a finding',
    report: `VERDICT: FAIL — credential leaked\nEvidence\n\n${SENTINEL}\n`,
    expected: 'FAIL',
    notes: [],
  },
  {
    name: 'a cut-off FAIL is still a finding',
    report: 'VERDICT: FAIL\nEvidence\n',
    expected: 'FAIL',
    notes: ['cut off mid-report'],
  },
  {
    name: 'INCONCLUSIVE is not a security finding',
    report: `VERDICT: INCONCLUSIVE\nEvidence\n\n${SENTINEL}\n`,
    expected: 'INCONCLUSIVE',
    notes: ['could not determine every check'],
  },
  {
    name: 'a missing report is inconclusive',
    report: null,
    expected: 'INCONCLUSIVE',
    notes: ['produced no report'],
  },
  {
    name: 'an empty report is inconclusive',
    report: '',
    expected: 'INCONCLUSIVE',
    notes: ['produced no report'],
  },
  {
    name: 'an unreadable verdict is not a pass',
    report: `Summary\nVERDICT: PASS\n\n${SENTINEL}\n`,
    expected: 'INCONCLUSIVE',
    notes: ['could not be read'],
  },
  {
    name: 'embedded whitespace is not PASS',
    report: `VERDICT:  PASS\n\n${SENTINEL}\n`,
    expected: 'INCONCLUSIVE',
    notes: ['could not be read'],
  },
  {
    name: 'a PASS prefix with a suffix is unreadable',
    report: `VERDICT: PASS but unfinished\n\n${SENTINEL}\n`,
    expected: 'INCONCLUSIVE',
    notes: ['could not be read'],
  },
  // Both conditions hold at once, and each is reported on its own terms: one
  // note per condition, never one block per combination.
  {
    name: 'an unreadable and unfinished report records both conditions',
    report: 'garbled\nevidence\n',
    expected: 'INCONCLUSIVE',
    notes: ['could not be read', 'cut off mid-report'],
  },
];

for (const scenario of cases) {
  test(`reporting: ${scenario.name}`, (t) => {
    const { dir, env } = fixture(t);
    ghStub(dir);
    if (scenario.report !== null)
      writeFileSync(join(dir, 'audit-report.md'), scenario.report);
    const result = spawnSync('bash', ['-c', reporting], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(
      result.status,
      scenario.expected === 'PASS' ? 0 : 1,
      result.stderr,
    );
    const calls = ghCalls(dir);
    assert.equal(
      calls.some((args) => args[0] === 'issue' && args[1] === 'close'),
      scenario.expected === 'PASS',
    );
    if (scenario.expected === 'PASS') return;
    const body = readFileSync(join(dir, 'audit-comment.md'), 'utf8');
    assert.match(
      body,
      scenario.expected === 'FAIL'
        ? /Audit failed/
        : /Audit reached no usable verdict/,
    );
    for (const note of scenario.notes ?? [])
      assert.ok(body.includes(note), `missing note: ${note}`);
    // Whatever the run did write is published; a report is never summarised away.
    if (scenario.report)
      assert.ok(body.includes(scenario.report.split('\n')[0]), body);
  });
}

// Upward only. FAIL is the ceiling: an inconclusive run must not relabel an
// issue that already carries real findings, and the title never needs walking
// back down, because a PASS closes the issue outright.
for (const [name, report, retitles] of [
  ['a FAIL retitles the open issue', 'VERDICT: FAIL\nEvidence\n', true],
  [
    'an INCONCLUSIVE never retitles a FAIL issue',
    'VERDICT: INCONCLUSIVE\n',
    false,
  ],
]) {
  test(`reporting: ${name}`, (t) => {
    const { dir, env } = fixture(t);
    ghStub(dir);
    writeFileSync(join(dir, 'audit-report.md'), report);
    const result = spawnSync('bash', ['-c', reporting], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(result.status, 1, result.stderr);
    const calls = ghCalls(dir);
    assert.ok(
      calls.some((args) => args[0] === 'issue' && args[1] === 'comment'),
      'expected an append',
    );
    assert.ok(
      !calls.some((args) => args[0] === 'issue' && args[1] === 'create'),
      'expected no second issue',
    );
    const edits = calls.filter(
      (args) => args[0] === 'issue' && args[1] === 'edit',
    );
    assert.equal(edits.length, retitles ? 1 : 0, JSON.stringify(calls));
    if (retitles)
      assert.match(
        edits[0].join(' '),
        /\[security-audit\] FAIL on \d{4}-\d{2}-\d{2}/,
      );
  });
}

test('reporting: with no open issue a new one is filed under the label', (t) => {
  const { dir, env } = fixture(t);
  ghStub(dir, false);
  writeFileSync(join(dir, 'audit-report.md'), 'VERDICT: FAIL\nEvidence\n');
  const result = spawnSync('bash', ['-c', reporting], {
    cwd: dir,
    env,
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  const create = ghCalls(dir).find(
    (args) => args[0] === 'issue' && args[1] === 'create',
  );
  assert.ok(create, 'expected an issue to be created');
  assert.match(
    create.join(' '),
    /\[security-audit\] FAIL on \d{4}-\d{2}-\d{2}/,
  );
  assert.ok(create.includes('security-audit-failure'), create.join(' '));
});

/** A report the shape of the one whose only finding was cut off its issue. */
const longReport = [
  'VERDICT: FAIL',
  '',
  '### FAIL IF results',
  '',
  ...Array.from(
    { length: 400 },
    (_, i) => `- clause ${i} — PASS. ${'evidence '.repeat(12)}`,
  ),
  '- the broken clause — FAIL. `index.ts:1`',
  '- the unreachable clause — UNVERIFIABLE. No daemon.',
  '',
  '### Qualitative findings',
  '',
  '**BLOCKER — the finding itself.**',
  '',
  SENTINEL,
  '',
].join('\n');

test('reporting: what did not pass survives the clamp, ahead of what did', (t) => {
  const { dir, env } = fixture(t);
  ghStub(dir, false);
  assert.ok(longReport.length > 40_000);
  writeFileSync(join(dir, 'audit-report.md'), longReport);
  const url = 'https://example.invalid/report';
  const result = spawnSync('bash', ['-c', reporting], {
    cwd: dir,
    env: { ...env, REPORT_URL: url },
    encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  const body = readFileSync(join(dir, 'audit-comment.md'), 'utf8');
  const order = [
    'VERDICT: FAIL',
    'the broken clause — FAIL',
    'the unreachable clause — UNVERIFIABLE',
    'BLOCKER — the finding itself',
    '- clause 0 — PASS',
    `[whole report](${url})`,
  ].map((text) => body.indexOf(text));
  assert.ok(!order.includes(-1), order.join(' '));
  assert.deepEqual(
    order,
    order.toSorted((a, b) => a - b),
  );
  // The step log is public.
  for (const text of ['broken clause', 'BLOCKER'])
    assert.ok(!(result.stdout + result.stderr).includes(text), text);
});

test('findings first drops no line, and leaves an unfamiliar report alone', () => {
  const reordered = findingsFirst(longReport).split('\n');
  for (const line of longReport.split('\n'))
    assert.ok(reordered.includes(line), line);
  for (const report of ['', 'garbled\nevidence\n', 'VERDICT: FAIL\n'])
    assert.equal(findingsFirst(report), report);
});

const EMBARGO = 'diffplug/pgstencil-embargo';

/** The text of one workflow step, comments aside. */
function stepText(stepName) {
  const lines = workflow.split('\n');
  const { at, indent } = findStep(lines, stepName);
  const end = lines.findIndex(
    (line, i) => i > at && line.search(/\S/) === indent && /^\s*- /.test(line),
  );
  return lines
    .slice(at, end < 0 ? undefined : end)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
}

// This repository is public, its issues and artifacts with it, so every step
// that handles what the audit found writes to the private one only.
test('the report, the transcript and the issue go only to the embargo repository', () => {
  const embargoSteps = [
    'Verify the embargo repository is reachable and private',
    'Archive audit transcript',
    'Surface result, file or close issue',
  ];
  for (const name of embargoSteps) {
    const step = stepText(name);
    assert.ok(
      step.includes('GH_TOKEN: ${{ secrets.AUDIT_EMBARGO_TOKEN }}'),
      name,
    );
    assert.ok(step.includes(`GH_REPO: ${EMBARGO}\n`), name);
    assert.ok(!step.includes('github.token'), name);
    assert.ok(!/--repo\b|\s-R\b/.test(step), name);
  }
  const code = workflow
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');
  // No other step, the agent's included, holds that token.
  assert.equal(
    code.split('secrets.AUDIT_EMBARGO_TOKEN').length - 1,
    embargoSteps.length,
  );
  assert.ok(!code.includes('upload-artifact'));
  assert.ok(
    !/^\s+[a-z-]+: write\b/m.test(code),
    'the workflow token is read-only',
  );
  // The check comes before the audit has anything to lose.
  assert.ok(
    code.indexOf(embargoSteps[0]) < code.indexOf('Audit against SECURITY.md'),
  );
});

for (const [name, answer, status] of [
  ['a private embargo repository', "process.stdout.write('true\\n')", 0],
  ['a public embargo repository', "process.stdout.write('false\\n')", 1],
  ['an unusable token', 'process.exit(1)', 1],
]) {
  test(`preflight: ${name} ${status ? 'stops' : 'lets'} the audit${status ? '' : ' start'}`, (t) => {
    const { dir, env } = fixture(t);
    stub(dir, 'gh', answer);
    const result = spawnSync(
      'bash',
      [
        '-ec',
        workflowRunBlock(
          workflow,
          'Verify the embargo repository is reachable and private',
        ),
      ],
      { cwd: dir, env: { ...env, GH_REPO: EMBARGO }, encoding: 'utf8' },
    );
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout.includes('::error::'), status === 1);
  });
}

/** Run the archive step against a `gh` whose first `failures` calls fail. */
function archive(t, files, failures = 0) {
  const { dir, env } = fixture(t);
  for (const [name, content] of Object.entries(files))
    writeFileSync(join(dir, name), content);
  stub(dir, 'sleep', '');
  stub(
    dir,
    'gh',
    `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      const request = JSON.parse(fs.readFileSync(args[args.indexOf('--input') + 1], 'utf8'));
      fs.appendFileSync('gh-calls.jsonl', JSON.stringify({ args, request }) + '\\n');
      const calls = fs.readFileSync('gh-calls.jsonl', 'utf8').trim().split('\\n').length;
      if (calls <= ${failures}) { process.stdout.write('{"message":"conflict"}'); process.exit(1); }
      process.stdout.write('https://example.invalid/' + args[3] + '\\n');
    `,
  );
  const result = spawnSync(
    'bash',
    ['-ec', workflowRunBlock(workflow, 'Archive audit transcript')],
    {
      cwd: dir,
      env: {
        ...env,
        GH_REPO: EMBARGO,
        GITHUB_RUN_ATTEMPT: '1',
        GITHUB_OUTPUT: join(dir, 'output'),
        SINKS: `${publishedSinks.join('\n')}\n`,
      },
      encoding: 'utf8',
    },
  );
  const output = existsSync(join(dir, 'output'))
    ? readFileSync(join(dir, 'output'), 'utf8')
    : '';
  return { result, output, calls: ghCalls(dir) };
}

test('archive: each file is committed whole to the embargo repository and linked', (t) => {
  const files = {
    'claude-execution-output.json': `${'{"é":"transcript"}\n'.repeat(100_000)}`,
    'audit-report.md': 'VERDICT: PASS\n',
  };
  const { result, output, calls } = archive(t, files);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls.length, 2);
  for (const [i, name] of publishedSinks.entries()) {
    const { args, request } = calls[i];
    assert.match(
      args.join(' '),
      new RegExp(
        `^api -X PUT repos/${EMBARGO}/contents/runs/\\d{4}-\\d{2}-\\d{2}-123-1/${name} `,
      ),
    );
    assert.ok(
      Buffer.from(request.content, 'base64').toString() === files[name],
      name,
    );
    // The output names the reporting step reads.
    const key = name.split('.')[0];
    assert.match(output, new RegExp(`^${key}=https://\\S+/${name}$`, 'm'));
    assert.ok(workflow.includes(`steps.archive.outputs.${key} }}`), key);
  }
});

test('archive: a lost race is retried, a lasting failure is an annotation, a missing file neither', (t) => {
  const files = { 'audit-report.md': 'VERDICT: PASS\n' };
  const raced = archive(t, files, 1);
  assert.equal(raced.result.status, 0, raced.result.stderr);
  assert.equal(raced.calls.length, 2);
  assert.match(raced.output, /^audit-report=https:/);
  assert.ok(!raced.result.stdout.includes('::warning::'));
  const lost = archive(t, files, 99);
  assert.equal(lost.result.status, 0, lost.result.stderr);
  assert.equal(lost.output, '');
  assert.match(lost.result.stdout, /::warning::audit-report\.md/);
  assert.equal(archive(t, {}).calls.length, 0);
});

test('redaction covers every published sink', (t) => {
  const { dir, env } = fixture(t);
  for (const sink of publishedSinks)
    writeFileSync(
      join(dir, sink),
      `before ${env.CLAUDE_CODE_OAUTH_TOKEN} between ${env.GH_TOKEN} after`,
    );
  const result = spawnSync(
    'bash',
    ['-c', workflowRunBlock(workflow, 'Redact secrets from agent output')],
    {
      cwd: dir,
      env,
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(
    publishedSinks.length >= 2,
    `expected every sink, got ${publishedSinks.join(', ')}`,
  );
  for (const sink of publishedSinks)
    assert.equal(
      readFileSync(join(dir, sink), 'utf8'),
      'before *** between *** after',
    );
  assert.match(
    result.stdout,
    /::warning::Redacted 4 literal secret occurrence/,
  );
});

test('a throwing redactor removes every published sink', (t) => {
  const { dir, env } = fixture(t);
  for (const sink of publishedSinks)
    writeFileSync(join(dir, sink), env.CLAUDE_CODE_OAUTH_TOKEN);
  stub(dir, 'node', 'process.exit(1);');
  const result = spawnSync(
    'bash',
    ['-c', workflowRunBlock(workflow, 'Redact secrets from agent output')],
    {
      cwd: dir,
      env,
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 1);
  for (const sink of publishedSinks)
    assert.equal(existsSync(join(dir, sink)), false, sink);
});

// The local runner applies the same grammar CI does. 'FAIL — explained' pins
// that an appended explanation is still a finding rather than an unreadable
// report; status alone cannot tell the two apart, so that row checks the
// message too. The `false` rows write no sentinel: a PASS on line 1 of a
// cut-off report does not exit zero here either.
for (const [verdict, cliExit, expected, sentinel = true] of [
  ['PASS', 0, 0],
  ['FAIL', 0, 1],
  ['FAIL — explained', 0, 1],
  ['INCONCLUSIVE', 0, 1],
  ['PASS extra', 0, 1],
  ['PASS', 7, 1],
  ['PASS', 0, 1, false],
  ['FAIL', 0, 1, false],
]) {
  test(`local runner: ${verdict}, CLI exit ${cliExit}${sentinel ? '' : ', no sentinel'}`, (t) => {
    const { dir, env } = fixture(t);
    copyFileSync(
      join(repo, 'scripts/security-audit-local.sh'),
      join(dir, 'scripts/security-audit-local.sh'),
    );
    mkdirSync(join(dir, '.github/audit'), { recursive: true });
    for (const name of ['_preamble', 'security']) {
      copyFileSync(
        join(repo, `.github/audit/${name}.md`),
        join(dir, `.github/audit/${name}.md`),
      );
    }
    // Reads the output file out of the prompt, so the domain file declaring a
    // different one fails here rather than producing an empty run.
    stub(
      dir,
      'claude',
      `
      const fs = require('node:fs');
      const prompt = process.argv[3];
      const output = prompt.match(/\\*\\*Output file:\\*\\* \\x60([^\\x60]+)\\x60/)[1];
      fs.writeFileSync(output, ${JSON.stringify(`VERDICT: ${verdict}\nEvidence\n${sentinel ? `${SENTINEL}\n\n` : ''}`)});
      process.exit(${cliExit});
    `,
    );
    const result = spawnSync('bash', ['scripts/security-audit-local.sh'], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
    assert.equal(result.status, expected, result.stderr);
    if (cliExit === 0)
      assert.ok(existsSync(join(dir, 'audit-report.md')), 'expected a report');
    if (cliExit === 0 && verdict.startsWith('FAIL')) {
      assert.ok(!result.stderr.includes('no readable verdict'), result.stderr);
      assert.match(result.stderr, /reports FAIL/);
    }
    if (cliExit === 0 && !sentinel)
      assert.match(result.stderr, /cut off before finishing/);
  });
}

// The producer side. Every consumer above is pinned by executing the shipped
// text, but the literal the agent is told to write lives only in
// `_preamble.md` — so without this the producer could be renamed and the whole
// suite would stay green against a sentinel nothing writes.
test('the preamble tells the auditor to write the sentinel every reader waits for', () => {
  const preamble = readFileSync(
    join(repo, '.github/audit/_preamble.md'),
    'utf8',
  );
  const written = [...preamble.matchAll(/^printf '[^']*' >> <your report>$/gm)];
  assert.equal(
    written.length,
    1,
    'expected exactly one closing `printf` in the preamble',
  );
  assert.match(
    written[0][0],
    new RegExp(SENTINEL.replace(/[-[\]{}()*+?.,\\^$|#]/g, '\\$&')),
  );
  // The verdict line the reporting step reads, and the fail-closed value it
  // opens as.
  assert.match(preamble, /^printf 'VERDICT: INCONCLUSIVE\\n/m);
  assert.match(preamble, /never buffered in your context/i);
});

// The consumer contract in PACKAGES.md is the job's check-run name, so the
// trigger that produces one per commit and the name it produces are both
// pinned here rather than left to review.
test('the workflow keeps the triggers and the job name a consumer reads', () => {
  assert.match(workflow, /^on:\n(?:.*\n)*? {2}push:\n {4}branches: \[main\]$/m);
  assert.match(workflow, /^ {2}schedule:\n {4}- cron: '51 4 \* \* \*'$/m);
  assert.match(workflow, /^ {2}workflow_dispatch:$/m);
  assert.match(workflow, /^ {2}security-audit:\n {4}name: security-audit$/m);
  // A superseded commit on `main` still needs its own verdict.
  assert.ok(
    !/^concurrency:/m.test(workflow),
    'the audit must not cancel a superseded run',
  );
});

test('the auditor can authenticate the live GitHub policy checks and redact its token', () => {
  const lines = workflow.split('\n');
  for (const stepName of [
    'Audit against SECURITY.md',
    'Redact secrets from agent output',
  ]) {
    const { at } = findStep(lines, stepName);
    const runAt = lines.findIndex(
      (line, i) => i > at && line.trim() === 'run: |',
    );
    assert.match(
      lines.slice(at, runAt).join('\n'),
      /^ {10}GH_TOKEN: \$\{\{ github.token \}\}$/m,
      `${stepName} needs the workflow token`,
    );
  }
  // Listing deployment branch policies needs Actions read; the branch rules
  // endpoint needs only the token's implicit Metadata read permission.
  assert.match(workflow.split('\njobs:')[0], /^ {2}actions: read\b/m);
});
