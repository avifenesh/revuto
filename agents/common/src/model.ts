/**
 * Supplier-agnostic model factory.
 *
 * Every LLM/embedding call in the engine goes through a `ModelSpec`. Chat
 * completions use `@ai-sdk/openai-compatible`; providers that expose
 * `/v1/responses` (for example Bedrock Mantle) use the small Responses adapter.
 * That keeps Bedrock, xAI/Grok, GLM, local vLLM/Ollama, etc. interchangeable per
 * role while preserving the endpoint contract each provider actually exposes.
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel, EmbeddingModel } from 'ai';
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamResult,
} from '@ai-sdk/provider';
import { isNativeRunner, type ModelSpec } from './config.js';
import { buildResponsesModel } from './responses-model.js';
import { buildConverseModel } from './converse-model.js';
import { grokCLIHeaders, grokCLIToken, usesGrokCLIAuth } from './grok-cli-auth.js';
import { isModelRefusal, refusalAllowsFallback } from './refusal.js';
import { AgyLanguageModel } from './agy-model.js';

export function resolveApiKey(spec: ModelSpec): string {
  if (spec.apiKeyEnv) return process.env[spec.apiKeyEnv] ?? '';
  if (spec.auth === 'grok') return process.env.GROK_API_KEY ?? '';
  return '';
}

/**
 * Model calls never follow a redirect: the request carries a key and the whole
 * prompt, and a cross-origin hop would replay the prompt to another host.
 */
const noRedirectFetch = (url: string | URL | Request, init?: RequestInit) => fetch(url, { ...init, redirect: 'error' });

function provider(spec: ModelSpec) {
  const isGrok = usesGrokCLIAuth(spec);
  return createOpenAICompatible({
    fetch: noRedirectFetch,
    name: spec.name ?? new URL(spec.baseURL).host,
    baseURL: spec.baseURL,
    apiKey: isGrok ? undefined : (resolveApiKey(spec) || undefined),
    ...(isGrok
      ? {
          headers: grokCLIHeaders(spec.model),
          fetch: async (url: string | URL | Request, init?: RequestInit) => {
            const token = resolveApiKey(spec) || (await grokCLIToken());
            const headers = new Headers(init?.headers);
            headers.set('authorization', `Bearer ${token}`);
            for (const [k, v] of Object.entries(grokCLIHeaders(spec.model))) {
              headers.set(k, v);
            }
            return noRedirectFetch(url, { ...init, headers });
          },
        }
      : {}),
  });
}

/** Chat/completion model for a role (review, curator, distill). */
export function buildChatModel(spec: ModelSpec): LanguageModel {
  const primary = buildSingleChatModel(spec);
  const fallbacks = (spec.fallbacks ?? []).map(buildChatModel) as LanguageModelV4[];
  return fallbacks.length ? new FallbackLanguageModel([primary, ...fallbacks]) : primary;
}

/** Embedding model — only when an embedder is configured. */
export function buildEmbeddingModel(spec: ModelSpec): EmbeddingModel {
  return provider(spec).textEmbeddingModel(spec.model);
}

function withoutFallbacks(spec: ModelSpec): ModelSpec {
  const { fallbacks, ...single } = spec;
  return single;
}

function buildSingleChatModel(spec: ModelSpec): LanguageModelV4 {
  const single = withoutFallbacks(spec);
  // The CLI completion bridge: AGY and Copilot return tool selections that revuto runs itself.
  if (single.api === 'agy' || single.api === 'copilot') return new AgyLanguageModel(single);
  if (isNativeRunner(single)) {
    throw new Error('CLI models are driven by the native review runner, not the OpenAI-compatible model factory');
  }
  if (single.api === 'responses') return buildResponsesModel(single) as LanguageModelV4;
  if (single.api === 'converse') return buildConverseModel(single) as LanguageModelV4;
  return provider(single).chatModel(single.model) as LanguageModelV4;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message));
}

export class FallbackLanguageModel implements LanguageModelV4 {
  readonly specificationVersion = 'v4' as const;
  readonly provider: string;
  readonly modelId: string;
  readonly supportedUrls: LanguageModelV4['supportedUrls'];

  private primaryIndex = 0;
  private readonly consecutiveFailures: number[];
  private static readonly DEMOTION_THRESHOLD = 2;

  constructor(private readonly models: readonly LanguageModelV4[]) {
    this.provider = models.map((m) => m.provider).join(' -> ');
    this.modelId = models.map((m) => m.modelId).join(' -> ');
    this.supportedUrls = models[0]?.supportedUrls ?? {};
    this.consecutiveFailures = new Array(models.length).fill(0);
  }

  /** Current active model index (0 unless dead primary has been demoted). */
  getActiveIndex(): number {
    return this.primaryIndex;
  }

  async doGenerate(options: LanguageModelV4CallOptions): Promise<LanguageModelV4GenerateResult> {
    return this.tryModels((model) => model.doGenerate(options));
  }

  async doStream(options: LanguageModelV4CallOptions): Promise<LanguageModelV4StreamResult> {
    return this.tryModels((model) => model.doStream(options));
  }

  private async tryModels<T>(call: (model: LanguageModelV4) => PromiseLike<T>): Promise<T> {
    const failures: string[] = [];
    for (let i = this.primaryIndex; i < this.models.length; i++) {
      const model = this.models[i];
      try {
        const result = await call(model);
        this.consecutiveFailures[i] = 0;
        return result;
      } catch (err) {
        if (isAbortError(err)) throw err;
        const message = err instanceof Error ? err.message : String(err);
        failures.push(`${model.provider}/${model.modelId}: ${message}`);
        // A refusal is the model declining this request, not the model being
        // down: log the category, try the next model, and do not count it
        // toward demotion. reasoning_extraction is not retried elsewhere.
        if (isModelRefusal(err)) {
          const next = this.models[i + 1];
          if (!refusalAllowsFallback(err) || !next) throw err;
          console.warn(`[model-fallback] ${model.provider}/${model.modelId} refused (category=${err.category}); trying ${next.provider}/${next.modelId}`);
          continue;
        }
        this.consecutiveFailures[i]++;

        if (i < this.models.length - 1) {
          console.warn(`[model-fallback] ${model.provider}/${model.modelId} failed: ${message}; trying ${this.models[i + 1].provider}/${this.models[i + 1].modelId}`);
        }

        if (
          i === this.primaryIndex &&
          this.consecutiveFailures[i] >= FallbackLanguageModel.DEMOTION_THRESHOLD &&
          this.primaryIndex < this.models.length - 1
        ) {
          this.primaryIndex++;
          const next = this.models[this.primaryIndex];
          console.warn(
            `[model-fallback] demoting dead primary ${model.provider}/${model.modelId} after ${this.consecutiveFailures[i]} consecutive failures; primary is now ${next.provider}/${next.modelId}`,
          );
        }
      }
    }
    throw new Error(`all model fallbacks failed: ${failures.join(' | ')}`);
  }
}

/** Total tokens from a generateText `usage`, for daily-budget accounting. */
export function tokensFrom(usage: unknown): number {
  const u = usage as { totalTokens?: number; outputTokens?: number } | undefined;
  return u?.totalTokens ?? u?.outputTokens ?? 0;
}

// Model families that tend to end a turn with prose instead of calling the
// terminal tool — they need explicit steering. Mirrors hermes-agent's
// TOOL_USE_ENFORCEMENT_MODELS. GLM (z.ai) is the one we hit in practice.
const TOOL_SHY_FAMILIES = ['glm', 'gpt', 'codex', 'gemini', 'gemma', 'grok', 'qwen', 'deepseek', 'kimi'];

/** Whether a model needs the tool-use enforcement guidance appended to its system prompt. */
export function needsToolUseEnforcement(spec: ModelSpec): boolean {
  const m = spec.model.toLowerCase();
  return TOOL_SHY_FAMILIES.some((f) => m.includes(f));
}

/**
 * Appended to a tool-driving agent's system prompt for tool-shy models. Reframed
 * from hermes-agent's TOOL_USE_ENFORCEMENT_GUIDANCE for revuto's terminal-tool loop:
 * the run is wasted unless it ends in a terminal tool call, not prose.
 */
export const TOOL_USE_ENFORCEMENT = `

## Tool-use enforcement

You drive this entirely through tool calls. Do not describe what you would do, summarize
your findings as prose, or end your turn with a plan — a text-only reply posts nothing and
the whole run is wasted. The moment you have gathered enough, make the tool call. Every
response must either make progress via a tool call or finish via your terminal tool. You
MUST end by calling exactly one terminal tool — never with a plain text message.`;
