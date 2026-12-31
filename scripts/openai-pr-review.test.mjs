import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const WORKFLOW_PATH = new URL('../.github/workflows/reusable-openai-pr-review.yml', import.meta.url);
const TEMPLATE_PATH = new URL('../workflow-templates/talrine-openai-pr-review.yml', import.meta.url);
const WORKFLOW_TEXT = readFileSync(WORKFLOW_PATH, 'utf8');
const TEMPLATE_TEXT = readFileSync(TEMPLATE_PATH, 'utf8');

function extractScript() {
  const startMarker = "          node --input-type=module <<'NODE'\n";
  const endMarker = '\n          NODE';
  const start = WORKFLOW_TEXT.indexOf(startMarker);
  assert.notEqual(start, -1, 'Expected inline Node ESM script in reusable-openai-pr-review.yml');
  const bodyStart = start + startMarker.length;
  const end = WORKFLOW_TEXT.indexOf(endMarker, bodyStart);
  assert.notEqual(end, -1, 'Expected closing NODE heredoc marker');
  return WORKFLOW_TEXT.slice(bodyStart, end)
    .split('\n')
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line))
    .join('\n');
}

function runScenario(mode) {
  const dir = mkdtempSync(join(tmpdir(), 'talrine-reusable-review-'));
  try {
    const summaryFile = join(dir, 'summary.md');
    const callsFile = join(dir, 'calls.json');
    const scriptFile = join(dir, 'runner.mjs');
    const workflowScript = extractScript();

    const harness = `
import { writeFileSync } from 'node:fs';
const mode = ${JSON.stringify(mode)};
const calls = [];
let prReads = 0;

globalThis.fetch = async (url, init = {}) => {
  const parsed = new URL(url);
  const method = init.method ?? 'GET';
  const body = init.body ? JSON.parse(init.body) : null;
  calls.push({ host: parsed.host, method, path: parsed.pathname });
  writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(calls));

  const jsonResp = (status, data) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  });

  if (parsed.pathname === '/repos/talrine-platform/talrine-accounts') {
    return jsonResp(200, { private: mode !== 'public_repo' });
  }
  if (parsed.pathname.endsWith('/pulls/42')) {
    prReads += 1;
    const repo = 'talrine-platform/talrine-accounts';
    const head = mode === 'drift' && prReads === 2 ? 'd'.repeat(40) : 'a'.repeat(40);
    return jsonResp(200, {
      state: 'open',
      draft: mode === 'draft',
      title: 'Reusable review test PR',
      user: { login: mode === 'dependabot' ? 'dependabot[bot]' : 'ZAKYUPRO' },
      head: { repo: { full_name: mode === 'fork' ? 'Other/fork' : repo }, sha: head },
      base: { repo: { full_name: repo }, sha: 'b'.repeat(40), ref: 'main' },
      changed_files: 1,
    });
  }
  if (parsed.pathname.includes('/compare/')) {
    return jsonResp(200, { merge_base_commit: { sha: 'c'.repeat(40) } });
  }
  if (parsed.pathname.endsWith('/pulls/42/files')) {
    return jsonResp(200, [
      { filename: 'src/lib.rs', status: 'modified', additions: 3, deletions: 1, patch: '@@ -1 +1 @@\\n-a\\n+b' },
    ]);
  }
  if (parsed.pathname === '/v1/responses' && method === 'POST') {
    if (body?.store !== false || body?.max_output_tokens !== 8000) {
      throw new Error('Unexpected responses config');
    }
    if (String(body?.input ?? '').includes('mock-token')) {
      throw new Error('GitHub token leaked');
    }
    return jsonResp(200, {
      id: 'resp_reusable_1',
      status: mode === 'incomplete' ? 'incomplete' : 'completed',
      model: 'gpt-5.5-2026-04-23',
      usage: { input_tokens: 500, output_tokens: 200, total_tokens: 700 },
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Clean diff <img src=x>' }],
        },
      ],
    });
  }
  return jsonResp(500, { error: { code: 'unexpected_route' } });
};

${workflowScript}
`;
    writeFileSync(scriptFile, harness, 'utf8');

    const result = spawnSync(process.execPath, [scriptFile], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GITHUB_REPOSITORY: 'talrine-platform/talrine-accounts',
        REVIEW_PR_NUMBER: '42',
        REVIEW_EXPECTED_HEAD_SHA: 'a'.repeat(40),
        REVIEW_TRIGGER_EVENT: 'pull_request',
        REVIEW_RUN_ID: '987654',
        REVIEW_SERVER_URL: 'https://github.com',
        REVIEW_BASE_BRANCH: 'main',
        REVIEW_MODEL: 'gpt-5.5',
        REVIEW_REASONING_EFFORT: 'low',
        REVIEW_MAX_OUTPUT_TOKENS: '8000',
        REVIEW_MAX_DIFF_CHARS: '120000',
        OPENAI_API_KEY: 'mock-key',
        REVIEW_GITHUB_TOKEN: 'mock-token',
        GITHUB_STEP_SUMMARY: summaryFile,
      },
    });

    const summary = (() => {
      try {
        return readFileSync(summaryFile, 'utf8');
      } catch {
        return '';
      }
    })();
    const calls = (() => {
      try {
        return JSON.parse(readFileSync(callsFile, 'utf8'));
      } catch {
        return [];
      }
    })();
    return { status: result.status, stderr: result.stderr, summary, calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('reusable workflow and starter template enforce read-only org boundaries', () => {
  assert.match(WORKFLOW_TEXT, /github\.repository_owner == 'talrine-platform'/u);
  assert.match(WORKFLOW_TEXT, /contents:\s*read/u);
  assert.match(WORKFLOW_TEXT, /pull-requests:\s*read/u);
  assert.doesNotMatch(WORKFLOW_TEXT, /pull-requests:\s*write|contents:\s*write|actions\/checkout/u);
  assert.match(TEMPLATE_TEXT, /reusable-openai-pr-review\.yml@v1/u);
});

test('reusable workflow succeeds for private org repo and escapes output', () => {
  const res = runScenario('success');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.summary, /Clean diff &lt;img src=x&gt;/u);
  assert.match(res.summary, /`resp_reusable_1`/u);
});

for (const mode of ['public_repo', 'fork', 'draft', 'dependabot']) {
  test(`reusable workflow rejects ${mode} before calling OpenAI API`, () => {
    const res = runScenario(mode);
    assert.notEqual(res.status, 0);
    assert.equal(res.summary, '');
    assert.ok(!res.calls.some((c) => c.host === 'api.openai.com'));
  });
}

for (const mode of ['drift', 'incomplete']) {
  test(`reusable workflow fails closed on ${mode}`, () => {
    const res = runScenario(mode);
    assert.notEqual(res.status, 0);
    assert.equal(res.summary, '');
  });
}
