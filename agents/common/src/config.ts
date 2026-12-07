/**
 * Local engine configuration.
 *
 * Replaces the old AWS env-var surface (S3 bucket / keys, Secrets Manager ARN,
 * Bedrock model id, AgentCore registry id). One JSON file describes the vault
 * location, GitHub token source, per-role models, and schedules. Per-repo
 * overrides live in the vault's reviewer notes (see daemon/store), not here.
 */
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { homedir } from 'node:os';

/** Resolve a path, expanding a leading `~` to the home directory first. */
function resolveHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return resolve(homedir(), p.slice(2));
  return resolve(p);
}

export interface ModelSpec {
  /** OpenAI-compatible base URL, e.g. http://localhost:8000/v1 or a gateway. */
  readonly baseURL: string;
  /** Model id as the endpoint expects it (e.g. "global.anthropic.claude-opus-5-5", "qwen3-8b"). */
  readonly model: string;
  /** API surface. chat/responses/converse use HTTP; agy uses a native CLI for all roles; claude/codex are native review runners; copilot reviews and completes. Defaults to chat. */
  readonly api?: 'chat' | 'responses' | 'converse' | 'agy' | 'claude' | 'codex' | 'copilot';
  /** Reasoning effort for Responses/reasoning models. Converse Claude defaults to "medium"; "max" is its ceiling. */
  readonly reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * Auth mode. For HTTP model calls, "auto" uses apiKeyEnv first, then AWS signing for bedrock-mantle / bedrock-runtime,
   * and "grok" uses ~/.grok/auth.json or GROK_API_KEY. "agy-oauth" uses the AGY CLI's cached Google OAuth session.
   * "subscription" runs a native Claude or Codex reviewer on the operator's plan: Claude through CLAUDE_CODE_OAUTH_TOKEN
   * (from `claude setup-token`), Codex through the ChatGPT login in revuto's Codex home. A `codex://openai` reviewer
   * with "bearer" uses an OpenAI API key from apiKeyEnv (default OPENAI_API_KEY).
   */
  readonly auth?: 'auto' | 'bearer' | 'aws' | 'grok' | 'agy-oauth' | 'subscription' | 'none';
  /** AWS region for SigV4-signed bedrock-mantle requests, and the Bedrock region a native Codex runner uses. */
  readonly awsRegion?: string;
  /** Env var holding the API key. Omit for keyless local endpoints. */
  readonly apiKeyEnv?: string;
  /** Optional provider label for diagnostics. */
  readonly name?: string;
  /** Native CLI executable. AGY defaults to $REVUTO_AGY_COMMAND or agy; Claude defaults to claude; Codex to $REVUTO_CODEX_COMMAND or codex. A relative path resolves against the daemon's working directory, never the PR checkout. */
  readonly command?: string;
  /** AGY CLI permission policy. "bypass" adds --dangerously-skip-permissions. */
  readonly permissionMode?: 'bypass' | 'settings';
  /** Ordered fallback models to try if this model call throws. */
  readonly fallbacks?: readonly ModelSpec[];
  /**
   * Embedder only: longest input in characters, cut before sending. Defaults to
   * 800, sized for a 512-token window; raise it for a longer-window model.
   */
  readonly maxInputChars?: number;
}

export interface GithubAppConfig {
  /** Numeric ID shown on the GitHub App settings page. */
  readonly appId: number;
  /** PEM private key generated for the App. The file must not live in the repository. */
  readonly privateKeyPath: string;
  /** Environment variable containing the GitHub webhook secret. */
  readonly webhookSecretEnv: string;
  /** Local receiver bind address. Keep loopback when using a tunnel. */
  readonly host: string;
  readonly port: number;
  readonly path: string;
  /** Optional account allowlist. Empty means every account where the App is installed. */
  readonly allowedOwners: readonly string[];
  /**
   * Repositories revuto never reviews: full names ("owner/name") or "owner/*".
   * A matching PR is skipped before anything is enqueued, counted, or checked.
   */
  readonly ignoredRepos?: readonly string[];
  readonly checkName: string;
  /** Delivery health polling cadence; defaults to three minutes. */
  readonly webhookHealthIntervalMinutes?: number;
  /** Consecutive failed deliveries needed to trigger repair; defaults to three. */
  readonly webhookFailureThreshold?: number;
  /** One executable + argv, or a sequence of argv arrays. Never passed to a shell. */
  readonly webhookRepairCommand?: readonly string[] | readonly (readonly string[])[];
  /** Extra environment variable names passed to repair, in addition to PATH and HOME. */
  readonly webhookRepairEnvAllowlist?: readonly string[];
}

/** When `models.reviewSmall` is set, which PRs it handles instead of `models.review`. */
export interface SmallReviewConfig {
  /** Diffs with at most this many changed lines (additions + deletions) are small. 0 disables the size rule. */
  readonly maxChangedLines: number;
  /** Route a PR whose every changed file is documentation, whatever its size. */
  readonly docsOnly: boolean;
  /** File extensions that count as documentation (lower-case, with the dot). */
  readonly docsExtensions: readonly string[];
  /** Path prefixes (directories) that count as documentation. */
  readonly docsPaths: readonly string[];
}

/** When `models.reviewMedium` is set, which PRs it handles instead of `models.review`. */
export interface MediumReviewConfig {
  /**
   * PRs with at most this many changed code lines go to the medium tier. Code
   * lines are additions plus deletions in files that are neither documentation
   * nor tests. 0 disables the medium tier.
   */
  readonly maxCodeLines: number;
}

/** PRs that touch these always go to the large tier (`models.review`). */
export interface RiskReviewConfig {
  /** Path globs (`**`, `*`, `?`) for code that always gets the full model: auth, migrations, CI, and the like. */
  readonly paths: readonly string[];
  /**
   * A changed code file matching the area of a learned concern reinforced at
   * least this many times is a hotspot. 0 turns hotspots off.
   */
  readonly hotspotMinReinforcement: number;
}

export interface GithubConfig {
  readonly tokenEnv: string;
  /** Optional real-time GitHub App receiver. Polling remains available without it. */
  readonly app?: GithubAppConfig;
}

export interface ReviewerConfig {
  /** Obsidian vault (or plain dir) where skills + memory live. */
  readonly vaultPath: string;
  readonly github: GithubConfig;
  readonly models: {
    readonly review: ModelSpec;
    /** Optional cheaper reviewer for small or docs-only PRs (see `review.small`). Absent = every PR uses `review`. */
    readonly reviewSmall?: ModelSpec;
    /** Optional mid-cost reviewer for PRs above the small tier with few changed code lines (see `review.medium`). */
    readonly reviewMedium?: ModelSpec;
    readonly curator: ModelSpec;
    readonly distill: ModelSpec;
    /**
     * Knowledge guard: approves feedback, concerns, skills and the textbook before
     * they are stored. HTTP models only (no tools). Absent = the HTTP models of the
     * distill, then curator, chains.
     */
    readonly guard?: ModelSpec;
    /** null = no embedder; dedup + skill selection fall back to LLM-judge / area-glob. */
    readonly embedder: ModelSpec | null;
  };
  /** cron expressions; defaults applied if absent. */
  readonly schedules: { readonly review: string; readonly learn: string; readonly decay: string };
  readonly review: {
    readonly maxSteps: number;
    /** Lifetime model-run attempts per PR, across heads; defaults to three. */
    readonly maxRounds?: number;
    readonly maxConcurrent?: number;
    readonly maxConcurrentPerRepo?: number;
    readonly allowWrite: boolean;
    /** Parent dir for per-repo working checkouts. */
    readonly workspaceDir: string;
    /** Routing rules for `models.reviewSmall`; `DEFAULT_SMALL_REVIEW` applies when absent. */
    readonly small?: SmallReviewConfig;
    /** Routing rules for `models.reviewMedium`; `DEFAULT_MEDIUM_REVIEW` applies when absent. */
    readonly medium?: MediumReviewConfig;
    /** Risk paths and hotspots that force the large tier; `DEFAULT_RISK_REVIEW` applies when absent. */
    readonly risk?: RiskReviewConfig;
    /**
     * Re-review only what changed since revuto's last reviewed head, and route
     * by that size (default true). False makes every review a full one.
     */
    readonly incremental?: boolean;
    /**
     * Let a small or medium tier hand a PR to `models.review` (default true):
     * when it answers `escalate`, or when it runs out of steps.
     */
    readonly escalate?: boolean;
    /**
     * Share (0 to 1) of small and medium reviews the large tier also runs on,
     * posting nothing, to measure what the cheaper tiers miss. Default 0.
     * Results go to <vault>/.shadow/<YYYY-MM>.jsonl. Native large tiers only.
     */
    readonly shadowSample?: number;
    /**
     * Largest PR head (sum of its file sizes) revuto checks out; 0 turns the check off.
     * Default 4 GiB: about three times the largest registered repo measured (1.34 GB),
     * while a compression-bomb PR expanding to hundreds of GB is refused before any fetch.
     */
    readonly maxCheckoutBytes?: number;
  };
  /** Caps. 0 = unlimited. Run/comment/token counts are per repo per UTC day. */
  readonly limits: {
    /**
     * Per-run output-token cap for each agent. `review` is undefined when the
     * config does not set it; `reviewOutputTokens` then picks a default for the
     * routed review model (see there).
     */
    readonly maxOutputTokens: { readonly review?: number; readonly curator: number; readonly distill: number };
    /** Max review runs per repo per day. */
    readonly dailyReviews: number;
    /** Max comments processed per learn pass (per batch). */
    readonly learnBatch: number;
    /** Max comments processed per repo per day. */
    readonly dailyLearn: number;
    /** Shared daily token budget across ALL agents (review + curator + distill), per repo. */
    readonly dailyTokens: number;
    /** Max review runs per PR author per repo per day. 0 = unlimited. Maintainers are never refused. */
    readonly dailyReviewsPerAuthor?: number;
  };
  /** Memory backend. Skills are always Obsidian markdown; this is concerns/cursors/vectors. */
  readonly store: {
    readonly backend: 'sqlite' | 'surreal';
    readonly surreal: { readonly url: string; readonly namespace: string; readonly username?: string; readonly password?: string };
  };
}

const DEFAULT_SCHEDULES = { review: '*/12 * * * *', learn: '0 */4 * * *', decay: '0 3 * * *' };
const DEFAULT_REVIEW = { maxSteps: 150, maxRounds: 3, maxConcurrent: 4, maxConcurrentPerRepo: 2, allowWrite: false, workspaceDir: '' };
const DEFAULT_MAX_OUTPUT_TOKENS = { curator: 16384, distill: 8192 };
export const DEFAULT_MAX_CHECKOUT_BYTES = 4 * 1024 ** 3;
/**
 * Default review cap when `limits.maxOutputTokens.review` is unset. On Claude,
 * thinking counts toward the cap, and 128K is the Opus 5.5 / Sonnet 5 ceiling.
 * Other endpoints (local vLLM, GLM, chat APIs) can 400 above their own limit,
 * so a chain with any non-Claude model keeps the old 32K default.
 */
export const DEFAULT_REVIEW_OUTPUT_TOKENS = { claude: 128000, other: 32768 } as const;

/** True for Anthropic (Claude) model ids and inference profiles on Bedrock. */
export function isAnthropicModelId(model: string): boolean {
  const m = model.toLowerCase();
  return m.includes('anthropic.') || m.startsWith('claude');
}

/** True for specs driven by a native agent CLI (AGY, Claude Code, Codex, Copilot) instead of an HTTP model API. */
export function isNativeRunner(spec: ModelSpec): boolean {
  return spec.api === 'agy' || spec.api === 'claude' || spec.api === 'codex' || spec.api === 'copilot';
}

function isClaudeSpec(spec: ModelSpec): boolean {
  return spec.api === 'claude' || (spec.api === 'converse' && isAnthropicModelId(spec.model));
}

function modelChain(spec: ModelSpec): ModelSpec[] {
  return [spec, ...(spec.fallbacks ?? []).flatMap(modelChain)];
}

/**
 * Output cap for a review run on `spec` (the routed model, after small-PR
 * routing or a refusal fallback). An explicit config value always wins; the
 * same cap goes to every model in a fallback chain, so the Claude default
 * applies only when the whole chain is Claude.
 */
export function reviewOutputTokens(config: ReviewerConfig, spec: ModelSpec = config.models.review): number {
  const explicit = config.limits.maxOutputTokens.review;
  if (explicit !== undefined) return explicit;
  return modelChain(spec).every(isClaudeSpec) ? DEFAULT_REVIEW_OUTPUT_TOKENS.claude : DEFAULT_REVIEW_OUTPUT_TOKENS.other;
}
export const DEFAULT_SMALL_REVIEW: SmallReviewConfig = {
  maxChangedLines: 200,
  docsOnly: true,
  docsExtensions: ['.md', '.mdx', '.txt', '.rst', '.adoc'],
  docsPaths: ['docs/', 'doc/', 'notes/'],
};
export const DEFAULT_MEDIUM_REVIEW: MediumReviewConfig = { maxCodeLines: 500 };
export const DEFAULT_RISK_REVIEW: RiskReviewConfig = { paths: [], hotspotMinReinforcement: 3 };
const MODEL_APIS = ['chat', 'responses', 'converse', 'agy', 'claude', 'codex', 'copilot'] as const;
const REVIEW_ROLES = ['review', 'reviewSmall', 'reviewMedium'];
const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const AUTH_MODES = ['auto', 'bearer', 'aws', 'grok', 'agy-oauth', 'subscription', 'none'] as const;
const CODEX_BASE_URLS = ['codex://bedrock', 'codex://openai'];
const AGY_PERMISSION_MODES = ['bypass', 'settings'] as const;

/**
 * Auto-load environment variables from ~/.config/revuto/env or <vault>/env if present.
 * Does not overwrite existing non-empty environment variables.
 */
export function loadRevutoEnv(vaultPath?: string, sharedKeys?: ReadonlySet<string>): void {
  // revuto's own files load whole. Files other tools own load only the variables
  // the config names (key variables, token and webhook secret), so they cannot
  // inject a base URL, a CLI command or NODE_OPTIONS into revuto and its children.
  const candidates: Array<{ file: string; only?: ReadonlySet<string> }> = [
    { file: join(homedir(), '.config', 'revuto', 'env') },
    { file: join(homedir(), '.config', 'gh-shared', 'token.env'), only: sharedKeys ?? new Set() },
    { file: join(homedir(), '.hermes', '.env'), only: sharedKeys ?? new Set() },
    { file: join(vaultPath ?? defaultVaultPath(), 'env') },
  ];
  for (const { file, only } of candidates) {
    if (!existsSync(file)) continue;
    try {
      const content = readFileSync(file, 'utf8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        if (only && !only.has(key)) continue;
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (process.env[key] === undefined || process.env[key] === '') {
          process.env[key] = val;
        }
      }
    } catch {
      /* ignore read errors */
    }
  }
}

/** Environment variable names a raw config refers to: model keys, the GitHub token, the webhook secret. */
function referencedEnv(raw: any): Set<string> {
  // Credential names revuto and its CLIs read by default, when the config does not name them.
  // Routing variables (base URLs, provider switches, CLI commands) are never taken from these files.
  const names = new Set<string>(['GH_TOKEN', 'GITHUB_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'REVUTO_SURREAL_PASSWORD',
    'REVUTO_GITHUB_WEBHOOK_SECRET', 'OPENAI_API_KEY', 'GROK_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_CODE_OAUTH_TOKEN', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN']);
  if (typeof raw?.github?.tokenEnv === 'string') names.add(raw.github.tokenEnv);
  if (typeof raw?.github?.app?.webhookSecretEnv === 'string') names.add(raw.github.app.webhookSecretEnv);
  const walk = (spec: any): void => {
    if (!spec || typeof spec !== 'object') return;
    if (typeof spec.apiKeyEnv === 'string') names.add(spec.apiKeyEnv);
    if (spec.auth === 'grok') names.add('GROK_API_KEY');
    for (const f of Array.isArray(spec.fallbacks) ? spec.fallbacks : []) walk(f);
  };
  for (const spec of Object.values(raw?.models ?? {})) walk(spec);
  return names;
}

function requireField<T>(v: T | undefined, name: string): T {
  if (v === undefined || v === null || v === '') throw new Error(`config: required field "${name}" is missing`);
  return v;
}

function optionalEnum<T extends string>(value: unknown, name: string, allowed: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  if (allowed.includes(value as T)) return value as T;
  throw new Error(`config: ${name} must be one of ${allowed.join(', ')}`);
}

function checkModel(m: ModelSpec | undefined, role: string): ModelSpec {
  if (!m) throw new Error(`config: models.${role} is required`);
  requireField(m.baseURL, `models.${role}.baseURL`);
  requireField(m.model, `models.${role}.model`);
  if (typeof m.baseURL !== 'string') throw new Error(`config: models.${role}.baseURL must be a string`);
  if (typeof m.model !== 'string') throw new Error(`config: models.${role}.model must be a string`);
  const api = optionalEnum(m.api, `models.${role}.api`, MODEL_APIS);
  const reasoningEffort = optionalEnum(m.reasoningEffort, `models.${role}.reasoningEffort`, REASONING_EFFORTS);
  const auth = optionalEnum(m.auth, `models.${role}.auth`, AUTH_MODES);
  if (m.awsRegion !== undefined && typeof m.awsRegion !== 'string') throw new Error(`config: models.${role}.awsRegion must be a string`);
  if (m.apiKeyEnv !== undefined && typeof m.apiKeyEnv !== 'string') throw new Error(`config: models.${role}.apiKeyEnv must be a string`);
  if (m.name !== undefined && typeof m.name !== 'string') throw new Error(`config: models.${role}.name must be a string`);
  if (m.command !== undefined && (typeof m.command !== 'string' || !m.command.trim())) throw new Error(`config: models.${role}.command must be a non-empty string`);
  const permissionMode = optionalEnum(m.permissionMode, `models.${role}.permissionMode`, AGY_PERMISSION_MODES);
  if (api === 'agy' && auth !== 'agy-oauth') {
    throw new Error(`config: models.${role}.auth must be agy-oauth when models.${role}.api is agy`);
  }
  // A fallback is checked as `review.fallbacks[0]`; it serves the role it hangs off.
  const baseRole = role.split('.')[0];
  if (m.maxInputChars !== undefined) {
    if (baseRole !== 'embedder') throw new Error(`config: models.${role}.maxInputChars applies only to models.embedder`);
    if (!Number.isInteger(m.maxInputChars) || m.maxInputChars < 1) throw new Error(`config: models.${role}.maxInputChars must be a positive integer`);
  }
  if (api === 'claude' && !REVIEW_ROLES.includes(baseRole)) {
    throw new Error(`config: native Claude CLI is supported only for models.review, models.reviewSmall and models.reviewMedium`);
  }
  if (api === 'codex' && !REVIEW_ROLES.includes(baseRole)) {
    throw new Error(`config: native Codex CLI is supported only for models.review, models.reviewSmall and models.reviewMedium`);
  }
  if (api === 'copilot') {
    if (baseRole === 'embedder') throw new Error('config: Copilot CLI serves no embeddings: models.embedder cannot use it');
    // Copilot signs in with its own login; revuto hands it no credential.
    if (m.baseURL !== 'copilot://local') throw new Error(`config: models.${role}.baseURL must be copilot://local`);
    if (auth !== undefined && auth !== 'none') throw new Error(`config: models.${role}.auth must be none when models.${role}.api is copilot`);
  }
  if (auth === 'subscription' && api !== 'claude' && api !== 'codex') {
    throw new Error(`config: models.${role}.auth subscription needs api claude or codex`);
  }
  if (api === 'codex') {
    if (!CODEX_BASE_URLS.includes(m.baseURL)) throw new Error(`config: models.${role}.baseURL must be codex://bedrock or codex://openai`);
    const openai = m.baseURL === 'codex://openai';
    if (openai && auth !== 'subscription' && auth !== 'bearer') {
      throw new Error(`config: models.${role} on codex://openai needs auth subscription (ChatGPT login) or bearer (OpenAI API key)`);
    }
    if (!openai && (auth === 'subscription' || auth === 'bearer')) {
      throw new Error(`config: models.${role}.auth ${auth} needs baseURL codex://openai`);
    }
  }
  if ((api === 'claude' || api === 'codex') && (reasoningEffort === 'none' || reasoningEffort === 'minimal')) {
    throw new Error(`config: native ${api === 'claude' ? 'Claude' : 'Codex'} CLI reasoningEffort must be low, medium, high, xhigh, or max`);
  }
  if (m.fallbacks !== undefined && !Array.isArray(m.fallbacks)) throw new Error(`config: models.${role}.fallbacks must be an array`);
  const fallbacks = m.fallbacks?.map((fallback, i) => checkModel(fallback, `${role}.fallbacks[${i}]`));
  const checked: ModelSpec = { ...m, api, reasoningEffort, auth, permissionMode, ...(fallbacks?.length ? { fallbacks } : {}) };
  // The review runner works through native CLIs first, then hands the rest of
  // the chain to the HTTP model factory, which cannot build a native spec. So
  // once a chain reaches an HTTP model, nothing after it may be native.
  if (!role.includes('.')) {
    const chain = modelChain(checked);
    const firstHttp = chain.findIndex((spec) => !isNativeRunner(spec));
    if (firstHttp >= 0 && chain.slice(firstHttp + 1).some(isNativeRunner)) {
      throw new Error(`config: models.${role} has a native CLI fallback after an HTTP model; native CLIs must come first in the chain`);
    }
  }
  return checked;
}

function checkSmallReview(raw: unknown): SmallReviewConfig {
  if (raw === undefined || raw === null) return DEFAULT_SMALL_REVIEW;
  if (typeof raw !== 'object') throw new Error('config: review.small must be an object');
  const r = raw as Record<string, unknown>;
  const maxChangedLines = r.maxChangedLines ?? DEFAULT_SMALL_REVIEW.maxChangedLines;
  if (!Number.isSafeInteger(maxChangedLines) || (maxChangedLines as number) < 0) throw new Error('config: review.small.maxChangedLines must be a non-negative integer');
  const docsOnly = r.docsOnly ?? DEFAULT_SMALL_REVIEW.docsOnly;
  if (typeof docsOnly !== 'boolean') throw new Error('config: review.small.docsOnly must be a boolean');
  const strings = (name: 'docsExtensions' | 'docsPaths'): readonly string[] => {
    const value = r[name] ?? DEFAULT_SMALL_REVIEW[name];
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string' || !v.trim())) {
      throw new Error(`config: review.small.${name} must be an array of non-empty strings`);
    }
    return value.map((v: string) => v.trim().toLowerCase());
  };
  return { maxChangedLines: maxChangedLines as number, docsOnly, docsExtensions: strings('docsExtensions'), docsPaths: strings('docsPaths') };
}

function checkMediumReview(raw: unknown): MediumReviewConfig {
  if (raw === undefined || raw === null) return DEFAULT_MEDIUM_REVIEW;
  if (typeof raw !== 'object') throw new Error('config: review.medium must be an object');
  const maxCodeLines = (raw as Record<string, unknown>).maxCodeLines ?? DEFAULT_MEDIUM_REVIEW.maxCodeLines;
  if (!Number.isSafeInteger(maxCodeLines) || (maxCodeLines as number) < 0) throw new Error('config: review.medium.maxCodeLines must be a non-negative integer');
  return { maxCodeLines: maxCodeLines as number };
}

function checkRiskReview(raw: unknown): RiskReviewConfig {
  if (raw === undefined || raw === null) return DEFAULT_RISK_REVIEW;
  if (typeof raw !== 'object') throw new Error('config: review.risk must be an object');
  const r = raw as Record<string, unknown>;
  const paths = r.paths ?? DEFAULT_RISK_REVIEW.paths;
  if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string' || !p.trim())) throw new Error('config: review.risk.paths must be an array of non-empty strings');
  const min = r.hotspotMinReinforcement ?? DEFAULT_RISK_REVIEW.hotspotMinReinforcement;
  if (!Number.isSafeInteger(min) || (min as number) < 0) throw new Error('config: review.risk.hotspotMinReinforcement must be a non-negative integer');
  return { paths: paths.map((p: string) => p.trim()), hotspotMinReinforcement: min as number };
}

/** The default vault: $REVUTO_VAULT, else ~/revuto. The config + skills + reviewer notes live here. */
export function defaultVaultPath(): string {
  return resolveHome(process.env.REVUTO_VAULT ?? '~/revuto');
}

/**
 * Resolve the config path. Order: explicit arg → $REVUTO_CONFIG → $REVIEWER_CONFIG
 * → <vault>/revuto.config.json. The working directory is never searched: a config
 * names endpoints, key variables and CLI binaries, so a revuto.config.json in a
 * cloned repo or a PR checkout must not be able to redirect credentials.
 */
function defaultConfigPath(): string {
  if (process.env.REVUTO_CONFIG) return process.env.REVUTO_CONFIG;
  if (process.env.REVIEWER_CONFIG) return process.env.REVIEWER_CONFIG;
  return join(defaultVaultPath(), 'revuto.config.json');
}

export function resolveConfigPath(path?: string): string {
  return resolve(path ?? defaultConfigPath());
}

export function loadConfig(path?: string): ReviewerConfig {
  loadRevutoEnv();
  const file = resolveConfigPath(path);
  let raw: any;
  if (!existsSync(file)) {
    throw new Error(`config: ${file} not found. Run \`revuto init-config\` to create a starter config, then edit vaultPath + models.`);
  }
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`config: cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }

  // vaultPath defaults to the config file's own folder — so the config can live
  // inside the vault and the user controls everything (config + skills + reviewers) there.
  const vaultPath = raw.vaultPath ? resolveHome(raw.vaultPath) : dirname(file);
  loadRevutoEnv(vaultPath, referencedEnv(raw));
  const tokenEnv = raw.github?.tokenEnv ?? 'GH_TOKEN';
  let githubApp: GithubAppConfig | undefined;
  if (raw.github?.app !== undefined) {
    const app = raw.github.app;
    const appId = Number(requireField(app.appId, 'github.app.appId'));
    if (!Number.isSafeInteger(appId) || appId <= 0) {
      throw new Error('config: github.app.appId must be a positive integer');
    }
    const privateKeyPath = resolveHome(requireField(app.privateKeyPath, 'github.app.privateKeyPath'));
    const webhookSecretEnv = app.webhookSecretEnv ?? 'REVUTO_GITHUB_WEBHOOK_SECRET';
    const host = app.host ?? '127.0.0.1';
    const port = app.port ?? 8787;
    const webhookPath = app.path ?? '/github/webhook';
    const allowedOwners = app.allowedOwners ?? [];
    const ignoredRepos = app.ignoredRepos ?? [];
    const checkName = app.checkName ?? 'revuto-review';
    const webhookHealthIntervalMinutes = app.webhookHealthIntervalMinutes ?? 3;
    const webhookFailureThreshold = app.webhookFailureThreshold ?? 3;
    const webhookRepairCommand = app.webhookRepairCommand;
    const webhookRepairEnvAllowlist = app.webhookRepairEnvAllowlist ?? [];
    if (!Array.isArray(webhookRepairEnvAllowlist) || webhookRepairEnvAllowlist.some((name: unknown) => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
      throw new Error('config: github.app.webhookRepairEnvAllowlist must be an array of environment variable names');
    }
    // Node turns overflowing timer delays into 1 ms, which would hammer GitHub.
    const maxTimerMinutes = Math.floor(2_147_483_647 / 60_000);
    if (!Number.isSafeInteger(webhookHealthIntervalMinutes) || webhookHealthIntervalMinutes < 1 || webhookHealthIntervalMinutes > maxTimerMinutes) {
      throw new Error(`config: github.app.webhookHealthIntervalMinutes must be an integer from 1 to ${maxTimerMinutes}`);
    }
    if (!Number.isSafeInteger(webhookFailureThreshold) || webhookFailureThreshold < 1 || webhookFailureThreshold > 100) {
      throw new Error('config: github.app.webhookFailureThreshold must be an integer from 1 to 100');
    }
    if (webhookRepairCommand !== undefined) {
      const validArgv = (argv: unknown): boolean => Array.isArray(argv) && argv.length > 0
        && argv.every((arg) => typeof arg === 'string' && !arg.includes('\0'))
        && typeof argv[0] === 'string' && argv[0].trim().length > 0;
      if (!validArgv(webhookRepairCommand) && !(Array.isArray(webhookRepairCommand)
        && webhookRepairCommand.length > 0 && webhookRepairCommand.every(validArgv))) {
        throw new Error('config: github.app.webhookRepairCommand must be an argv array or a non-empty sequence of argv arrays');
      }
    }
    if (typeof webhookSecretEnv !== 'string' || !webhookSecretEnv.trim()) {
      throw new Error('config: github.app.webhookSecretEnv must be a non-empty string');
    }
    if (typeof host !== 'string' || !host.trim()) {
      throw new Error('config: github.app.host must be a non-empty string');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('config: github.app.port must be an integer from 1 to 65535');
    }
    if (typeof webhookPath !== 'string' || !webhookPath.startsWith('/')) {
      throw new Error('config: github.app.path must start with "/"');
    }
    if (!Array.isArray(allowedOwners) || allowedOwners.some((owner: unknown) => typeof owner !== 'string' || !owner.trim())) {
      throw new Error('config: github.app.allowedOwners must be an array of non-empty strings');
    }
    if (typeof checkName !== 'string' || !checkName.trim()) {
      throw new Error('config: github.app.checkName must be a non-empty string');
    }
    if (!Array.isArray(ignoredRepos) || ignoredRepos.some((entry: unknown) => typeof entry !== 'string' || !/^[^\s/]+\/(\*|[^\s/]+)$/.test(entry.trim()))) {
      throw new Error('config: github.app.ignoredRepos must be an array of "owner/name" or "owner/*" strings');
    }
    githubApp = {
      appId,
      privateKeyPath,
      webhookSecretEnv,
      host,
      port,
      path: webhookPath,
      allowedOwners,
      ignoredRepos: ignoredRepos.map((entry: string) => entry.trim()),
      checkName,
      webhookHealthIntervalMinutes,
      webhookFailureThreshold,
      webhookRepairEnvAllowlist,
      ...(webhookRepairCommand !== undefined ? { webhookRepairCommand } : {}),
    };
  }
  const models = {
    review: checkModel(raw.models?.review, 'review'),
    ...(raw.models?.reviewSmall ? { reviewSmall: checkModel(raw.models.reviewSmall, 'reviewSmall') } : {}),
    ...(raw.models?.reviewMedium ? { reviewMedium: checkModel(raw.models.reviewMedium, 'reviewMedium') } : {}),
    curator: checkModel(raw.models?.curator, 'curator'),
    distill: checkModel(raw.models?.distill, 'distill'),
    ...(raw.models?.guard ? { guard: checkModel(raw.models.guard, 'guard') } : {}),
    embedder: raw.models?.embedder ? checkModel(raw.models.embedder, 'embedder') : null,
  };
  // The guard judges untrusted text, so it must be a plain model with no tools.
  if (models.guard && modelChain(models.guard).some(isNativeRunner)) {
    throw new Error('config: models.guard must be HTTP models only (chat, responses or converse); native CLIs have tools');
  }
  if (!models.guard && ![...modelChain(models.distill), ...modelChain(models.curator)].some((spec) => !isNativeRunner(spec))) {
    throw new Error('config: set models.guard to an HTTP model; distill and curator have none for the knowledge guard');
  }
  const schedules = { ...DEFAULT_SCHEDULES, ...(raw.schedules ?? {}) };
  const review = {
    ...DEFAULT_REVIEW,
    maxSteps: raw.review?.maxSteps ?? DEFAULT_REVIEW.maxSteps,
    maxRounds: raw.review?.maxRounds ?? DEFAULT_REVIEW.maxRounds,
    maxConcurrent: raw.review?.maxConcurrent ?? DEFAULT_REVIEW.maxConcurrent,
    maxConcurrentPerRepo: raw.review?.maxConcurrentPerRepo ?? DEFAULT_REVIEW.maxConcurrentPerRepo,
    allowWrite: raw.review?.allowWrite ?? DEFAULT_REVIEW.allowWrite,
    workspaceDir: resolveHome(raw.review?.workspaceDir ?? `${vaultPath}/.workspaces`),
    small: checkSmallReview(raw.review?.small),
    medium: checkMediumReview(raw.review?.medium),
    risk: checkRiskReview(raw.review?.risk),
    incremental: raw.review?.incremental ?? true,
    escalate: raw.review?.escalate ?? true,
    shadowSample: raw.review?.shadowSample ?? 0,
    maxCheckoutBytes: Math.max(0, raw.review?.maxCheckoutBytes ?? DEFAULT_MAX_CHECKOUT_BYTES),
  };
  if (typeof review.shadowSample !== 'number' || !(review.shadowSample >= 0 && review.shadowSample <= 1)) {
    throw new Error('config: review.shadowSample must be a number from 0 to 1');
  }
  if (typeof review.incremental !== 'boolean') throw new Error('config: review.incremental must be a boolean');
  if (typeof review.escalate !== 'boolean') throw new Error('config: review.escalate must be a boolean');
  if (!Number.isSafeInteger(review.maxRounds) || review.maxRounds < 1) throw new Error('config: review.maxRounds must be a positive integer');
  for (const key of ['maxConcurrent', 'maxConcurrentPerRepo'] as const) {
    if (!Number.isSafeInteger(review[key]) || review[key] < 1) throw new Error(`config: review.${key} must be a positive integer`);
  }
  const mot = raw.limits?.maxOutputTokens ?? {};
  const limits = {
    maxOutputTokens: {
      // legacy review.maxOutputTokens still honored for the review cap
      review: mot.review ?? raw.review?.maxOutputTokens,
      curator: mot.curator ?? DEFAULT_MAX_OUTPUT_TOKENS.curator,
      distill: mot.distill ?? DEFAULT_MAX_OUTPUT_TOKENS.distill,
    },
    dailyReviews: Math.max(0, raw.limits?.dailyReviews ?? 0),
    learnBatch: Math.max(0, raw.limits?.learnBatch ?? 0),
    dailyLearn: Math.max(0, raw.limits?.dailyLearn ?? 0),
    dailyTokens: Math.max(0, raw.limits?.dailyTokens ?? 0),
    dailyReviewsPerAuthor: Math.max(0, raw.limits?.dailyReviewsPerAuthor ?? 0),
  };

  const store = {
    // Default backend is SurrealDB (native vector search); set "sqlite" to opt into the zero-dep file store.
    backend: raw.store?.backend === 'sqlite' ? ('sqlite' as const) : ('surreal' as const),
    surreal: {
      url: raw.store?.surreal?.url ?? 'http://127.0.0.1:8000/rpc',
      namespace: raw.store?.surreal?.namespace ?? 'reviewer',
      username: raw.store?.surreal?.username ?? 'root',
      // The generated password in ~/.config/revuto/env; 'root' only for stores started before it existed.
      password: raw.store?.surreal?.password ?? process.env.REVUTO_SURREAL_PASSWORD ?? 'root',
    },
  };

  return { vaultPath, github: { tokenEnv, ...(githubApp ? { app: githubApp } : {}) }, models, schedules, review, limits, store };
}
