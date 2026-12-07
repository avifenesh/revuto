/**
 * GitHub Copilot CLI as a native review runner.
 *
 * A PR is untrusted input, so a review gets Copilot's three reading tools and
 * nothing else (a completion for another role gets none): no shell, no writes, no web, no MCP server. Copilot refuses a
 * path outside the checkout and the directories added here, links included, and
 * skips the checkout's hooks, MCP servers and instruction files. The diff and the
 * log, which a shell would have produced, are written to the scratch directory.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { ModelSpec } from './config.js';
import { reReviewPaths } from './incremental.js';
import { reviewGit } from './review-worktree.js';

export const COPILOT_REVIEW_TOOLS = ['view', 'grep', 'glob'] as const;
/** Copilot's tool names as the runner contract knows them. */
const TOOL_NAMES: Record<string, string> = { view: 'Read', grep: 'Grep', rg: 'Grep', glob: 'Glob' };

const COPILOT_PASSTHROUGH_KEYS = ['USER', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  // Copilot's login token lives in the desktop keyring, reached over the session bus.
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

/**
 * The environment of a run: a private HOME and COPILOT_HOME, locale, TLS and the
 * session bus. No GitHub token (Copilot would prefer it over its own login), model
 * key, webhook secret or other daemon credential.
 */
export function copilotEnvironment(home: string, copilotHome: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    HOME: home,
    COPILOT_HOME: copilotHome,
    COPILOT_CACHE_HOME: env.COPILOT_CACHE_HOME || join(env.HOME || homedir(), '.cache', 'copilot'),
    COPILOT_AUTO_UPDATE: 'false',
    COPILOT_DISABLE_LOGIN_SHELL_ENV: '1',
    COPILOT_DISABLE_DESKTOP_NOTIFICATIONS: '1',
  };
  for (const key of COPILOT_PASSTHROUGH_KEYS) {
    if (env[key] !== undefined) result[key] = env[key];
  }
  return result;
}

/**
 * Copilot Fusion, the multi-model mode, is the model "fusion" with a tier kept in
 * settings. Revuto names it as one model: fusion, fusion-high or fusion-max.
 */
export function fusionTier(model: string): 'standard' | 'high' | 'max' | undefined {
  const m = /^fusion(?:-(standard|high|max))?$/.exec(model);
  return m ? (m[1] as 'standard' | 'high' | 'max' | undefined) ?? 'standard' : undefined;
}

/**
 * Fill a private COPILOT_HOME with the operator's login (who is signed in, not
 * their settings, trusted folders, hooks or MCP servers).
 */
export async function prepareCopilotHome(copilotHome: string, model = '', env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const source = join(env.REVUTO_COPILOT_LOGIN_HOME || join(env.HOME || homedir(), '.copilot'), 'config.json');
  const missing = `Copilot CLI login not found in ${source}: run \`copilot login\``;
  const text = await readFile(source, 'utf8').catch(() => { throw new Error(missing); });
  // Copilot writes comment lines above its JSON.
  const config = JSON.parse(text.split('\n').filter((line) => !line.trimStart().startsWith('//')).join('\n')) as Record<string, unknown>;
  if (!config.lastLoggedInUser && !config.loggedInUsers) throw new Error(missing);
  const login = Object.fromEntries(['loggedInUsers', 'lastLoggedInUser', 'copilotTokens']
    .filter((key) => config[key] !== undefined).map((key) => [key, config[key]]));
  await writeFile(join(copilotHome, 'config.json'), JSON.stringify(login), { mode: 0o600 });
  const tier = fusionTier(model);
  await writeFile(join(copilotHome, 'settings.json'), JSON.stringify({ disableAllHooks: true, ...(tier ? { fusionTier: tier } : {}) }));
}

/** Arguments of a run. The prompt goes on stdin: a review prompt outgrows one argument. */
export function copilotArgs(spec: ModelSpec, logDir: string, addDirs: readonly string[] = [], tools: readonly string[] = COPILOT_REVIEW_TOOLS): string[] {
  const fusion = fusionTier(spec.model) !== undefined;
  return [
    '--model', fusion ? 'fusion' : spec.model,
    '--output-format', 'json',
    // An empty list would mean every tool, the shell included: "none" is the way to give none.
    `--available-tools=${tools.length ? tools.join(',') : 'none'}`,
    '--disable-builtin-mcps',
    '--no-custom-instructions',
    '--no-ask-user',
    '--no-auto-update',
    '--disallow-temp-dir',
    '--log-dir', logDir,
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
    // Fusion picks each model's effort itself.
    ...(spec.reasoningEffort && !fusion ? ['--reasoning-effort', spec.reasoningEffort] : []),
  ];
}

/**
 * Copilot attaches whatever an "@path" in its prompt names, anywhere on disk, and
 * a PR's title, body and comments are in the prompt. So no "@" goes in: a JSON
 * request escapes it, other text spells it out.
 */
export function withoutMentions(prompt: string, json = false): string {
  if (!prompt.includes('@')) return prompt;
  return json ? prompt.replaceAll('@', '\\u0040') : `In this message "(at)" stands for the at sign.\n\n${prompt.replaceAll('@', '(at)')}`;
}

/**
 * The files that stand in for the shell: the PR diff, its file list, the log and,
 * on a re-review, the new changes in the PR's own files. The clone is partial and
 * these commands hold no token, so nothing here may fetch.
 */
export async function writeReviewFiles(cwd: string, dir: string, diffRange?: string, sinceRange?: string, signal?: AbortSignal): Promise<string[]> {
  const git = (args: string[], discard = false): Promise<string> => reviewGit(args, { cwd, env: { GIT_NO_LAZY_FETCH: '1' }, signal, discard });
  const diff = ['diff', '--no-ext-diff', '--no-textconv'];
  const lines: string[] = [];
  const note = (name: string, what: string): string => {
    const path = join(dir, name);
    lines.push(`- ${what}: ${path}`);
    return path;
  };
  // A diff's size is the PR author's to choose: git writes it to the file itself,
  // so the daemon never holds it. The same holds for the log below.
  const addDiff = async (name: string, what: string, args: string[]): Promise<void> => {
    await git([...diff, `--output=${note(name, what)}`, ...args], true);
  };
  for (const range of [diffRange, sinceRange]) {
    if (range?.startsWith('-')) throw new Error('invalid diff range');
  }
  if (diffRange) {
    await addDiff('pr.diff', 'The pull request diff, read it first', [diffRange, '--']);
    await addDiff('pr.stat', 'Its changed files', ['--stat=200', diffRange, '--']);
    // File names only: line counts would need blobs a partial clone does not hold.
    // Commit messages are the author's too: the log goes straight to its file as well.
    await git(['log', '--no-renames', '--name-status', `--output=${note('history.txt', 'The commits of the pull request')}`, diffRange.replace('...', '..'), '--'], true);
  }
  if (sinceRange && diffRange) {
    // A base branch merged into the PR since the last review is not the PR's change.
    const [base, head] = diffRange.split(/\.{2,3}/);
    const paths = await reReviewPaths(git, base!, sinceRange.split('..')[0]!, head!);
    const what = 'Only what changed since your last review';
    if (paths.length) await addDiff('since.diff', what, [sinceRange, '--', ...paths.map((path) => `:(literal)${path}`)]);
    else await writeFile(note('since.diff', what), '');
  }
  return lines;
}

export interface CopilotStreamState {
  response?: string;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** A completion's JSON may carry null on purpose; a review's null fields are dropped. */
  readonly keepNulls?: boolean;
  readonly tools?: Map<string, string>;
}

/** Adapt Copilot CLI's `--output-format json` events to the native runner contract. */
export function normalizeCopilotEvents(record: Record<string, unknown>, state: CopilotStreamState & { tools: Map<string, string> }): Record<string, unknown>[] {
  const data = (record.data ?? {}) as Record<string, unknown>;
  const step = (update: Record<string, unknown>): Record<string, unknown> => ({ event: 'step_update', step_update: update });
  switch (record.type) {
    case 'assistant.message': {
      const content = typeof data.content === 'string' ? data.content : '';
      if (!content.trim()) return [];
      state.response = content;
      return [step({ step_type: 'text', text_delta: content })];
    }
    case 'tool.execution_start':
      // Text said before a tool call is narration, not the answer.
      state.response = undefined;
      state.tools.set(String(data.toolCallId), String(data.toolName));
      return [];
    case 'tool.execution_complete': {
      const id = String(data.toolCallId);
      const raw = state.tools.get(id) ?? String(data.toolName ?? 'copilot_tool');
      state.tools.delete(id);
      const output = (data.result as { content?: unknown } | undefined)?.content;
      const error = data.success === true ? undefined : (data.error as { message?: unknown } | undefined)?.message ?? output ?? 'tool failed';
      return [step({ step_type: 'tool', tool_name: TOOL_NAMES[raw] ?? raw, tool_info: { output, ...(error === undefined ? {} : { error }) } })];
    }
    case 'session.error':
      state.error = String(data.message ?? 'Copilot session error');
      return [];
    case 'session.usage_checkpoint': {
      const models = (data.providerModelMetrics ?? []) as Array<{ metrics?: { usage?: { inputTokens?: number; outputTokens?: number } } }>;
      state.inputTokens = models.reduce((sum, m) => sum + (m.metrics?.usage?.inputTokens ?? 0), 0);
      state.outputTokens = models.reduce((sum, m) => sum + (m.metrics?.usage?.outputTokens ?? 0), 0);
      return [];
    }
    case 'result': {
      const ok = record.exitCode === 0 && !!state.response;
      const input = state.inputTokens ?? 0;
      const output = state.outputTokens ?? 0;
      return [{ event: 'result', result: {
        status: ok ? 'SUCCESS' : 'ERROR',
        conversation_id: record.sessionId,
        response: state.response,
        error: ok ? undefined : state.error ?? (state.response ? `Copilot exited with ${String(record.exitCode)}` : 'Copilot gave no answer'),
        structured_output: parseVerdict(state.response, state.keepNulls),
        usage: { input_tokens: input, output_tokens: output, total_tokens: input + output },
      } }];
    }
    default:
      return [];
  }
}

/**
 * The JSON object that ends a final answer. Copilot enforces no output schema, so
 * a sentence or a code fence may lead it, and only a closing fence may follow it.
 * When an earlier object opens before it, which one was meant is not known (a
 * planted verdict can be quoted last), so none is taken. The caller validates.
 */
export function parseVerdict(response: string | undefined, keepNulls = false): unknown {
  const body = response?.trim().replace(/\s*```$/, '');
  if (!body) return undefined;
  for (let start = body.indexOf('{'); start >= 0; start = body.indexOf('{', start + 1)) {
    let value: unknown;
    try {
      value = JSON.parse(body.slice(start), keepNulls ? undefined : (_key, v) => (v === null ? undefined : v));
    } catch {
      continue;
    }
    return /\{\s*"/.test(body.slice(0, start)) ? undefined : value;
  }
  return undefined;
}
