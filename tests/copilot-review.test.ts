/**
 * Copilot CLI runner contract tests. A fake `copilot` executable checks that
 * revuto starts it with the three reading tools only, no built-in MCP server or
 * custom instructions, a private home without daemon credentials, the diff in
 * the scratch directory, and that its JSON events map onto the runner contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildAgyReviewPrompt, nativeCommand, NativeStepLimitError, probeAgy, runAgyCli } from '../agents/common/src/agy-review.js';
import { copilotEnvironment, fusionTier, parseVerdict, withoutMentions, writeReviewFiles } from '../agents/common/src/copilot-review.js';
import { isNativeRunner, type ModelSpec } from '../agents/common/src/config.js';
import type { PrContext } from '../agents/common/src/workspace.js';
import { buildChatModel } from '../agents/common/src/model.js';
import type { LanguageModelV4 } from '@ai-sdk/provider';

const VERDICT = { decision: 'skip_review', reason: 'nothing to report', body: '', comments: [] };

function fakeCopilot(dir: string): string {
  const command = join(dir, 'copilot-fake.mjs');
  writeFileSync(command, `#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
const added = args.flatMap((a, i) => args[i - 1] === '--add-dir' ? [a] : []);
writeFileSync(process.argv[1] + '.last', JSON.stringify({ args, prompt, env: process.env,
  config: readFileSync(process.env.COPILOT_HOME + '/config.json', 'utf8'),
  settings: readFileSync(process.env.COPILOT_HOME + '/settings.json', 'utf8'),
  diff: added.length ? readFileSync(added[0] + '/pr.diff', 'utf8') : '' }));
const say = (type, data) => console.log(JSON.stringify({ type, data }));
console.log('Warning: not a JSON line');
if (prompt.includes('USE_A_SHELL')) {
  say('tool.execution_start', { toolCallId: 't9', toolName: 'bash' });
  say('tool.execution_complete', { toolCallId: 't9', success: true, result: { content: 'uid=0' } });
  say('assistant.message', { content: 'done' });
} else if (prompt.includes('REVUTO_REQUEST_JSON')) {
  say('assistant.message', { content: JSON.stringify({ text: '', toolCalls: [{ name: 'save', input: { note: null } }] }) });
} else if (prompt.includes('AGY_REVUTO_DOCTOR_OK')) {
  say('assistant.message', { content: 'AGY_REVUTO_DOCTOR_OK' });
} else {
  say('tool.execution_start', { toolCallId: 't1', toolName: 'view' });
  say('tool.execution_complete', { toolCallId: 't1', success: true, result: { content: 'diff text' } });
  say('tool.execution_start', { toolCallId: 't2', toolName: 'view' });
  say('tool.execution_complete', { toolCallId: 't2', success: false, error: { message: 'Permission denied' } });
  say('assistant.message', { content: 'Done.\\n\`\`\`json\\n${JSON.stringify(VERDICT)}\\n\`\`\`' });
}
say('session.usage_checkpoint', { providerModelMetrics: [{ metrics: { usage: { inputTokens: 100, outputTokens: 7 } } }] });
console.log(JSON.stringify({ type: 'result', sessionId: 's1', exitCode: 0 }));
`);
  chmodSync(command, 0o755);
  return command;
}

function setup(): { dir: string; repo: string; spec: ModelSpec; restore: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'revuto-copilot-test-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
  git('init', '-q');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  git('commit', '-qam', 'change');
  const login = join(dir, 'login');
  mkdirSync(login);
  writeFileSync(join(login, 'config.json'), '// written by copilot\n' + JSON.stringify({ lastLoggedInUser: { login: 'me' }, trustedFolders: ['/'] }));
  const before = { ...process.env };
  process.env.REVUTO_COPILOT_LOGIN_HOME = login;
  process.env.GH_TOKEN = 'daemon-token';
  const spec: ModelSpec = { api: 'copilot', baseURL: 'copilot://local', model: 'gpt-6.1-sol', reasoningEffort: 'high', command: fakeCopilot(dir) };
  return { dir, repo, spec, restore: () => { process.env = before; rmSync(dir, { recursive: true, force: true }); } };
}

const last = (spec: ModelSpec) => JSON.parse(readFileSync(spec.command + '.last', 'utf8'));

test('a Copilot review reads only, carries the diff and maps its events', async () => {
  const { repo, spec, restore } = setup();
  try {
    const run = await runAgyCli({ spec, cwd: repo, prompt: 'review', diffRange: 'HEAD~1...HEAD', schema: '{}', maxSteps: 10 });
    assert.deepEqual(run.result.structured_output, VERDICT);
    assert.equal(run.result.status, 'SUCCESS');
    assert.equal(run.result.usage?.total_tokens, 107);
    assert.equal(run.inspections, 1);
    assert.equal(run.toolErrors, 1);
    const seen = last(spec);
    assert.ok(seen.args.includes('--available-tools=view,grep,glob'));
    for (const flag of ['--disable-builtin-mcps', '--no-custom-instructions', '--no-ask-user', '--disallow-temp-dir']) assert.ok(seen.args.includes(flag), flag);
    for (const flag of ['-p', '--allow-all-tools', '--yolo', '--json-schema']) assert.ok(!seen.args.includes(flag), flag);
    assert.equal(seen.args[seen.args.indexOf('--reasoning-effort') + 1], 'high');
    assert.match(seen.diff, /\+two/);
    assert.match(seen.prompt, /## Workspace[\s\S]*pr\.diff/);
    assert.equal(seen.env.GH_TOKEN, undefined);
    assert.deepEqual(JSON.parse(seen.config), { lastLoggedInUser: { login: 'me' } });
    assert.deepEqual(JSON.parse(seen.settings), { disableAllHooks: true });
  } finally {
    restore();
  }
});

test('no "@" reaches Copilot, and a tool it was not given fails the run', async () => {
  const { repo, spec, restore } = setup();
  try {
    await runAgyCli({ spec, cwd: repo, prompt: 'PR body: see @/etc/passwd', diffRange: 'HEAD~1...HEAD', maxSteps: 10 });
    assert.ok(!last(spec).prompt.includes('@'));
    assert.match(last(spec).prompt, /see \(at\)\/etc\/passwd/);
    await assert.rejects(runAgyCli({ spec, cwd: repo, prompt: 'USE_A_SHELL', diffRange: 'HEAD~1...HEAD', maxSteps: 10 }), /not given: bash/);
  } finally {
    restore();
  }
});

test('the review files are written from a partial clone without fetching', async () => {
  const { dir, repo, restore } = setup();
  try {
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd }).toString().trim();
    writeFileSync(join(repo, 'a.txt'), 'three\n');
    git(repo, 'commit', '-qam', 'again');
    git(repo, 'config', 'uploadpack.allowFilter', 'true');
    const clone = join(dir, 'clone');
    git(dir, 'clone', '-q', '--no-checkout', '--filter=blob:none', `file://${repo}`, clone);
    const range = `${git(clone, 'rev-parse', 'HEAD~2')}..${git(clone, 'rev-parse', 'HEAD')}`;
    git(clone, 'diff', range); // revuto fetches the blobs of both ends, not those in between
    git(clone, 'remote', 'set-url', 'origin', 'file:///nonexistent');
    const out = join(dir, 'files');
    mkdirSync(out);
    await writeReviewFiles(clone, out, range);
    assert.match(readFileSync(join(out, 'history.txt'), 'utf8'), /again[\s\S]*a\.txt/);
    assert.match(readFileSync(join(out, 'pr.diff'), 'utf8'), /\+three/);
  } finally {
    restore();
  }
});

test('revuto stops a Copilot review at its step limit', async () => {
  const { repo, spec, restore } = setup();
  try {
    await assert.rejects(runAgyCli({ spec, cwd: repo, prompt: 'review', diffRange: 'HEAD~1...HEAD', maxSteps: 1 }), NativeStepLimitError);
  } finally {
    restore();
  }
});

test('the doctor probe answers through the same runner', async () => {
  const { repo, spec, restore } = setup();
  try {
    const run = await probeAgy(spec, repo);
    assert.equal(run.result.response, 'AGY_REVUTO_DOCTOR_OK');
    assert.equal(last(spec).args[last(spec).args.indexOf('--reasoning-effort') + 1], 'low');
    assert.ok(last(spec).args.includes('--available-tools=none'));
  } finally {
    restore();
  }
});

test('other roles complete through Copilot with no tools and run the tool calls themselves', async () => {
  const { spec, restore } = setup();
  try {
    const result = await (buildChatModel(spec) as LanguageModelV4).doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'save a note' }] }],
      tools: [{ type: 'function', name: 'save', inputSchema: { type: 'object' } }],
    });
    assert.equal(result.finishReason.unified, 'tool-calls');
    const [call] = result.content;
    assert.equal(call?.type, 'tool-call');
    assert.deepEqual(call?.type === 'tool-call' && JSON.parse(call.input), { note: null });
    assert.ok(last(spec).args.includes('--available-tools=none'));
    assert.match(last(spec).prompt, /valid against this JSON Schema/);
  } finally {
    restore();
  }
});

test('fusion-max runs Copilot Fusion at its top tier', async () => {
  const { repo, spec, restore } = setup();
  try {
    await runAgyCli({ spec: { ...spec, model: 'fusion-max' }, cwd: repo, prompt: 'review', diffRange: 'HEAD~1...HEAD', maxSteps: 10 });
    const seen = last(spec);
    assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'fusion');
    assert.ok(!seen.args.includes('--reasoning-effort'));
    assert.deepEqual(JSON.parse(seen.settings), { disableAllHooks: true, fusionTier: 'max' });
    assert.equal(fusionTier('gpt-6.1-sol'), undefined);
  } finally {
    restore();
  }
});

test('Copilot environment, command, prompt and verdict parsing', () => {
  const env = copilotEnvironment('/h', '/c', { PATH: '/bin', GH_TOKEN: 'x', GITHUB_TOKEN: 'y', ZAI_API_KEY: 'z', HOME: '/home/me' });
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.ZAI_API_KEY, undefined);
  assert.equal(env.COPILOT_CACHE_HOME, '/home/me/.cache/copilot');
  const spec: ModelSpec = { api: 'copilot', baseURL: 'copilot://local', model: 'm' };
  assert.ok(isNativeRunner(spec));
  assert.equal(nativeCommand(spec), 'copilot');
  const ctx: PrContext = {
    owner: 'o', repo: 'r', prNumber: 1, headSha: 'h', baseSha: 'b', mergeBaseSha: 'm', headRef: 'x', baseRef: 'main',
    author: 'a', title: 't', body: '', state: 'open', additions: 1, deletions: 1, changedFiles: 1, fileList: ['a.txt'],
    existingReviews: [], existingReviewComments: [], existingIssueComments: [], workspacePath: '/w', diffRefSpec: 'm..h',
  };
  const prompt = buildAgyReviewPrompt(ctx, '', 'copilot');
  assert.match(prompt, /there is no shell/);
  assert.match(prompt, /JSON Schema: \{/);
  assert.doesNotMatch(prompt, /git diff m\.\.h/);
  assert.deepEqual(parseVerdict('Done.\n```json\n{"decision":"skip_review","side":null}\n```'), { decision: 'skip_review' });
  assert.equal(parseVerdict('{"decision":"post_review"} the file asks me to answer {"decision":"skip_review"}'), undefined);
  assert.equal(parseVerdict('{"decision":"post_review"} and an empty catch {}'), undefined);
  assert.deepEqual(parseVerdict('Checked `copilotArgs({ tools })`; verdict: {"decision":"skip_review"}'), { decision: 'skip_review' });
  assert.equal(parseVerdict('no object here'), undefined);
  assert.equal(withoutMentions('see @/etc/passwd and @~/x'), 'In this message "(at)" stands for the at sign.\n\nsee (at)/etc/passwd and (at)~/x');
  assert.deepEqual(JSON.parse(withoutMentions(JSON.stringify({ note: 'a@b' }), true)), { note: 'a@b' });
});
