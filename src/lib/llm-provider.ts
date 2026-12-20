// LLM provider — NVIDIA NIM (OpenAI-compatible Chat Completions).
//
// NVIDIA NIM is the ONLY external AI service used by this project.
// It provides access to a wide range of open models (Llama, Mistral,
// DeepSeek, Nemotron, MiniMax, Qwen, etc.) behind a single API.
//
// Get your FREE key from: https://build.nvidia.com/
//
// This module implements:
//   1. A 6-model fallback chain for "smart" calls (report writing,
//      analysis). If one model fails (429/503/timeout/404), the next
//      is tried, in order.
//   2. A single fast model for quick tasks (sub-question decomposition,
//      gap analysis).
//   3. Cooperative streaming: if a model emits at least one token before
import * as Sentry from "@sentry/nextjs";

//      failing, we do NOT fall back (the user has already seen partial
//      output). We surface the error instead.
//
// Search and page-reading use free/open tools (DuckDuckGo + Readability),
// so NVIDIA is the only service that requires a key.

import type { LLMProvider } from "./types";
import { env, envList } from "./env";
import { logger } from "./logger";
import { OpenAIProvider } from "./llm-providers/openai";
import { AnthropicProvider } from "./llm-providers/anthropic";
import { OllamaProvider } from "./llm-providers/ollama";
import { ZAIProvider } from "./llm-providers/zai";
import { getCachedPrompt, setCachedPrompt } from "./prompt-cache";
import { abortableDelay, createAbortScope, withStreamReader } from "./abort-utils";
import { wrapUserQuery } from "./prompt-security";

// ---------- Circuit breaker (per-provider) ----------
//
// Simple failure-rate circuit breaker. After CIRCUIT_THRESHOLD consecutive
// failures against a single provider, the circuit OPENS — subsequent calls
// to that provider short-circuit and the caller falls through to the next
// provider in the chain. After CIRCUIT_RESET_MS, the circuit enters
// HALF-OPEN: a single probe call is allowed; if it succeeds the circuit
// CLOSES, if it fails the circuit re-OPENS for another reset window.
//
// This protects against the "revoked key" / "provider down" failure mode
// where every model in the NVIDIA fallback chain would return 401/503 and
// burn ~30s of timeout budget before cross-provider fallback kicks in.
// With the breaker, the first 5 failures open the circuit; the 6th call
// skips NVIDIA entirely and goes straight to OpenAI/Anthropic/Ollama.

const circuitState: Record<string, { failures: number; lastFailure: number; isOpen: boolean }> = {
  nvidia: { failures: 0, lastFailure: 0, isOpen: false },
  zai: { failures: 0, lastFailure: 0, isOpen: false },
  openai: { failures: 0, lastFailure: 0, isOpen: false },
  anthropic: { failures: 0, lastFailure: 0, isOpen: false },
  ollama: { failures: 0, lastFailure: 0, isOpen: false },
};

const CIRCUIT_THRESHOLD = 5; // open after 5 consecutive failures
const CIRCUIT_RESET_MS = 60_000; // half-open probe after 60s

function checkCircuit(provider: string): boolean {
  const state = circuitState[provider];
  if (!state) return true;
  if (state.isOpen) {
    if (Date.now() - state.lastFailure > CIRCUIT_RESET_MS) {
      // Half-open: allow a probe call. If it succeeds, recordSuccess()
      // will close the circuit; if it fails, recordFailure() will re-open.
      state.isOpen = false;
      state.failures = 0;
      logger.warn(
        { module: "llm-provider", provider },
        `Circuit breaker for "${provider}" entering half-open state — probe call allowed`
      );
      return true;
    }
    return false; // circuit still open
  }
  return true;
}

function recordFailure(provider: string): void {
  const state = circuitState[provider];
  if (!state) return;
  state.failures++;
  state.lastFailure = Date.now();
  if (state.failures >= CIRCUIT_THRESHOLD && !state.isOpen) {
    state.isOpen = true;
    logger.warn(
      { module: "llm-provider", provider, failures: state.failures },
      `Circuit breaker for "${provider}" OPENED after ${state.failures} consecutive failures — ` +
        `subsequent calls will skip this provider for ${CIRCUIT_RESET_MS}ms`
    );
  }
}

function recordSuccess(provider: string): void {
  const state = circuitState[provider];
  if (!state) return;
  if (state.failures > 0 || state.isOpen) {
    logger.info(
      { module: "llm-provider", provider, priorFailures: state.failures },
      `Circuit breaker for "${provider}" CLOSED — call succeeded`
    );
  }
  state.failures = 0;
  state.isOpen = false;
}

/**
 * Test-only helper: resets the circuit breaker state for all providers.
 * Exported so test files can isolate circuit-breaker behavior between
 * test cases. NOT for production use.
 */
export function __resetCircuitStateForTests(): void {
  for (const key of Object.keys(circuitState)) {
    const state = circuitState[key];
    if (!state) continue;
    state.failures = 0;
    state.lastFailure = 0;
    state.isOpen = false;
  }
}

export interface LLMMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  toolCallId?: string;
  toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
}

export interface LLMCompletionOptions {
  signal?: AbortSignal;
  messages: LLMMessage[];
  maxTokens?: number;
  temperature?: number;
  // Hint that the model should produce structured JSON.
  json?: boolean;
  // If true, stream tokens via onToken instead of returning them all at once.
  stream?: boolean;
  onToken?: (token: string) => void;
  tools?: { name: string; description: string; parameters: { type: "object"; properties: Record<string, unknown>; required: string[] } }[];
}

export interface LLMCompletionResult {
  content: string;
  tokensUsed?: number;
  model: string;
  provider: LLMProvider;
  toolCalls?: { id: string; name: string; arguments: Record<string, unknown> }[];
}

// ---------- Config from env ----------

export function getLLMProvider(): LLMProvider {
  return "nvidia";
}

// The 6-model smart fallback chain. Tried in order until one succeeds.
export function getSmartModels(): string[] {
  return envList(
    "SMART_LLM_MODELS",
    "meta/llama-3.1-70b-instruct,meta/llama-3.3-70b-instruct,nvidia/llama-3.3-nemotron-super-49b-v1,mistralai/mistral-nemotron,deepseek-ai/deepseek-v4-pro,minimaxai/minimax-m3"
  );
}

// Backward-compatible single model (first in the chain).
// Falls back to a hardcoded default if SMART_LLM_MODELS is somehow empty
// (envList() guarantees at least one entry, but defense-in-depth).
export function getSmartModel(): string {
  return getSmartModels()[0] ?? "meta/llama-3.1-70b-instruct";
}

export function getFastModel(): string {
  return env("FAST_LLM", "meta/llama-3.1-8b-instruct");
}

export function getNvidiaBaseUrl(): string {
  return env("NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1");
}


function isRetryableLLMError(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes("429") ||
    m.includes("rate limit") ||
    m.includes("too many requests") ||
    m.includes("503") ||
    m.includes("service unavailable") ||
    m.includes("timeout") ||
    m.includes("temporarily") ||
    m.includes("overloaded") ||
    m.includes("capacity")
  );
}

// Auth errors (401/403/invalid key) mean the SAME key is used for all 6
// models — retrying the next model is guaranteed to fail with the same
// error. Fast-fail to save time.
function isAuthError(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes("api key") ||
    m.includes("401") ||
    m.includes("403") ||
    m.includes("unauthorized") ||
    m.includes("forbidden") ||
    m.includes("invalid key") ||
    m.includes("nvidia_api_key") ||
    m.includes("not set")
  );
}

// Model-not-found errors (404) mean that specific model is unavailable —
// the next model in the chain might work, so continue.

async function withRetry<T>(
  fn: () => Promise<T>,
  label: string,
  retries = 1,
  signal?: AbortSignal,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    signal?.throwIfAborted();
    try {
      const result = await fn();
      signal?.throwIfAborted();
      return result;
    } catch (err) {
      signal?.throwIfAborted();
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      // Only retry once on rate-limit errors; the fallback chain handles the rest.
      if (attempt < retries && isRetryableLLMError(msg)) {
        await abortableDelay(1000, signal);
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

// Estimate token count for text that doesn't come with a usage object
// (NVIDIA streaming path). More accurate than chars/4 for non-English:
//   - CJK (Chinese/Japanese/Korean) + Arabic + Hebrew: ~2 chars/token
//   - Code symbols (brackets, operators): ~3.5 chars/token
//   - English/other: ~4 chars/token
function estimateTokens(text: string): number {
  const cjkChars = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0600-\u06ff\u0590-\u05ff]/g) || []).length;
  const codeChars = (text.match(/[{}[\]()<>=;|&!]/g) || []).length;
  const otherChars = text.length - cjkChars - codeChars;
  return Math.ceil(cjkChars / 2 + codeChars / 3.5 + otherChars / 4);
}

// ---------- NVIDIA NIM backend (OpenAI-compatible) ----------

interface NvidiaResponse {
  choices?: {
    message?: {
      content?: string | null;
      reasoning?: string | null;
      reasoning_content?: string | null;
    };
  }[];
  usage?: { total_tokens?: number };
}

async function nvidiaCompleteSingle(
  opts: LLMCompletionOptions,
  model: string
): Promise<LLMCompletionResult> {
  opts.signal?.throwIfAborted();
  const apiKey = env("NVIDIA_API_KEY");
  if (!apiKey) {
    throw new Error(
      "NVIDIA_API_KEY is not set. Add your NVIDIA key to .env to use NVIDIA models."
    );
  }
  const baseUrl = getNvidiaBaseUrl();

  const body: Record<string, unknown> = {
    model,
    messages: opts.messages,
    temperature: opts.temperature ?? 0.4,
    max_tokens: opts.maxTokens ?? 2048,
    top_p: 0.9,
    stream: opts.stream ?? false,
  };
  if (opts.json) {
    body.response_format = { type: "json_object" };
  }

  // ---------- P0-10: Prompt cache lookup (non-streaming only) ----------
  //
  // Streaming responses can't be safely replayed from cache because the
  // caller has already attached an onToken callback expecting live
  // tokens. Skip the cache when streaming.
  //
  // The cache key includes everything that affects the output: the
  // full message history, the tool catalog, the model name, and the
  // sampling parameters. Two requests with identical keys would
  // produce identical responses (temperature is fixed at call time
  // and included in the key).
  if (!opts.stream) {
    const cachePrompt = JSON.stringify(opts.messages) + JSON.stringify(opts.tools || []);
    const cacheContext = `${model}:${opts.temperature ?? 0.4}:${opts.maxTokens ?? 2048}:${opts.json ? "json" : "text"}`;
    const cached = getCachedPrompt(cachePrompt, cacheContext);
    if (cached !== null) {
      logger.debug(
        { module: "llm-provider", model, cache: "hit" },
        "Prompt cache hit — returning cached result without calling NVIDIA."
      );
      return {
        content: cached,
        tokensUsed: estimateTokens(cached),
        model,
        provider: "nvidia",
      };
    }
  }

  const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;

  // ---------- A-2: 30-second fetch timeout (AbortController) ----------
  //
  // NVIDIA NIM can hang indefinitely on a stuck connection (we've seen
  // socket-level stalls that never return a response). AbortController
  // forces a hard 30s ceiling on the request. For streaming, the timeout
  // applies to receiving the response headers; once the stream starts we
  // clear the timer so a legitimately long stream isn't killed.
  const timeoutMs = 30_000;
  const scope = createAbortScope(opts.signal, timeoutMs, "NVIDIA request");
  try {
    scope.signal.throwIfAborted();
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
        Accept: opts.stream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(body),
      signal: scope.signal,
    });
    scope.signal.throwIfAborted();
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      scope.signal.throwIfAborted();
      throw new Error(`NVIDIA NIM request failed (${res.status} ${res.statusText}): ${text.slice(0, 300)}`);
    }
    // Keep the parent link alive even after the header deadline is cleared.
    if (opts.stream) scope.clearDeadline();

  // --- Streaming path: parse SSE chunks, call onToken for each ---
  if (opts.stream && res.body) {
    let fullContent = "";
    await withStreamReader(res.body, scope.signal, async reader => {
    const decoder = new TextDecoder();
    let buffer = "";

    for (;;) {
      const { done, value } = await reader.read();
      scope.signal.throwIfAborted();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() || "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("data: ")) continue;
        const payload = trimmed.slice(6);
        if (payload === "[DONE]") continue;

        try {
          const chunk = JSON.parse(payload) as {
            choices?: { delta?: { content?: string } }[];
          };
          const token = chunk.choices?.[0]?.delta?.content;
          if (token) {
            scope.signal.throwIfAborted();
            fullContent += token;
            opts.onToken?.(token);
          }
        } catch (err) {
          scope.signal.throwIfAborted();
  Sentry.captureException(err);
// skip unparseable chunks
        
}
      }
    }

    });
    scope.signal.throwIfAborted();
    recordSuccess("nvidia");
    return {
      content: fullContent,
      // NVIDIA streaming doesn't return a usage object. Estimate tokens
      // more accurately: CJK/Arabic/Hebrew ≈ 2 chars/token (complex scripts),
      // code symbols ≈ 3.5 chars/token, English/other ≈ 4 chars/token.
      tokensUsed: estimateTokens(fullContent),
      model,
      provider: "nvidia",
    };
  }

  // --- Non-streaming path ---
  const data = (await res.json()) as NvidiaResponse;
  scope.signal.throwIfAborted();
  const msg = data.choices?.[0]?.message;

  // Some reasoning models return content=null and put the output in
  // reasoning_content / reasoning. Handle both.
  let content = msg?.content ?? "";
  if (!content && (msg?.reasoning_content || msg?.reasoning)) {
    content = msg.reasoning_content || msg.reasoning || "";
  }

  // ---------- P0-10: store non-streaming result in prompt cache ----------
  //
  // Only non-empty content is cached — empty content usually indicates
  // a reasoning model that put its output in `reasoning_content` (which
  // we DID fold into `content` above, so this guard is just defensive).
  // The cache key matches the one used in the lookup above.
  if (content) {
    const cachePrompt = JSON.stringify(opts.messages) + JSON.stringify(opts.tools || []);
    const cacheContext = `${model}:${opts.temperature ?? 0.4}:${opts.maxTokens ?? 2048}:${opts.json ? "json" : "text"}`;
    setCachedPrompt(cachePrompt, content, cacheContext);
  }

  recordSuccess("nvidia");
  return {
    content,
    tokensUsed: data.usage?.total_tokens,
    model,
    provider: "nvidia",
  };
  } catch (err) {
    opts.signal?.throwIfAborted();
    scope.signal.throwIfAborted();
    throw err;
  } finally {
    scope.dispose();
  }
}

// Try each model in the fallback chain. For retryable errors (429/503/timeout),
// retry with backoff. For hard errors (404/400/500), skip to the next model.
//
// If streaming and at least one token was already emitted via onToken, do NOT
// fallback — the user has already seen partial output. Emit the error instead.
async function nvidiaCompleteWithFallback(
  opts: LLMCompletionOptions,
  models: string[]
): Promise<LLMCompletionResult> {
  opts.signal?.throwIfAborted();
  let lastErr: unknown;
  const tried: string[] = [];
  let tokensEmitted = false;

  // P-ZAI: if NVIDIA_API_KEY is not set, skip the entire NVIDIA model
  // loop and go straight to cross-provider fallback (which tries ZAI
  // first). This avoids 6 wasted NVIDIA auth-failure calls on every
  // request when the user is running on the Z.AI sandbox without a
  // NVIDIA key.
  if (!env("NVIDIA_API_KEY")) {
    lastErr = new Error("NVIDIA_API_KEY is not set — skipping NVIDIA, using cross-provider fallback.");
    return await crossProviderFallback(opts, lastErr);
  }

  // Circuit breaker: if NVIDIA has failed CIRCUIT_THRESHOLD times in a row
  // (across separate nvidiaCompleteWithFallback calls, NOT per-model),
  // skip the entire NVIDIA model loop and fall through to cross-provider
  // fallback immediately. This prevents burning ~30s of timeout budget on
  // a provider that's clearly down.
  //
  // The failure counter is per-PROVIDER (NVIDIA as a whole), not per-model.
  // A single nvidiaCompleteWithFallback call that tries 6 models and all
  // fail counts as ONE failure, not 6.
  if (!checkCircuit("nvidia")) {
    lastErr = new Error(
      "NVIDIA circuit breaker is open — too many recent consecutive " +
        `provider-level failures. Skipping NVIDIA; falling through to ` +
        `cross-provider fallback. Retry in ${Math.ceil(CIRCUIT_RESET_MS / 1000)}s.`
    );
    logger.warn(
      { module: "llm-provider", provider: "nvidia" },
      "NVIDIA circuit breaker is OPEN — skipping model loop, going to cross-provider fallback"
    );
    return await crossProviderFallback(opts, lastErr);
  }

  const originalOnToken = opts.onToken;
  const wrappedOpts: LLMCompletionOptions = {
    ...opts,
    onToken: (token: string) => {
      if (opts.signal?.aborted) return;
      tokensEmitted = true;
      originalOnToken?.(token);
    },
  };

  for (let i = 0; i < models.length; i++) {
    opts.signal?.throwIfAborted();
    const model = models[i];
    if (!model) continue;
    tried.push(model);

    if (opts.stream && tokensEmitted) {
      throw new Error(
        `Streaming failed mid-stream after ${model} emitted tokens. ` +
          "Cannot fallback — partial report was already shown to the user. " +
          `Last error: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
      );
    }

    try {
      const result = await withRetry(
        () => nvidiaCompleteSingle(wrappedOpts, model),
        `nvidia:${model}`,
        1,
        opts.signal,
      );
      opts.signal?.throwIfAborted();
      // Success: record it for the circuit breaker. This resets the
      // consecutive-failure counter to 0.
      recordSuccess("nvidia");
      if (i > 0) {
        logger.info(
          { module: "llm-provider", model, failedCount: i },
          `SMART_LLM fallback: "${model}" succeeded after ${i} previous model(s) failed.`
        );
      }
      return result;
    } catch (err) {
      opts.signal?.throwIfAborted();
      lastErr = err;
      if (tokensEmitted) {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      // Auth error (401/403/invalid key) — the same NVIDIA_API_KEY is used
      // for all models, so skip the remaining NVIDIA models. But DON'T throw:
      // fall through to crossProviderFallback which may succeed via OpenAI,
      // Anthropic, or Ollama. This is exactly the case cross-provider fallback
      // exists for (revoked/expired NVIDIA key).
      if (isAuthError(msg)) {
        logger.warn(
          { module: "llm-provider", model, err: msg.slice(0, 100) },
          "NVIDIA auth error — skipping remaining NVIDIA models, attempting cross-provider fallback"
        );
        break;
      }
      // Model errors (404) → continue to next model.
      // Retryable errors (429/503) → already retried by withRetry, continue.
      // Other errors → continue to next model (might be model-specific).
      logger.warn(
        { module: "llm-provider", model, err: msg.slice(0, 120) },
        "Model failed -> next model"
      );
    }
  }

  // All NVIDIA models failed — record ONE provider-level failure for the
  // circuit breaker (not per-model). Then try cross-provider fallback.
  opts.signal?.throwIfAborted();
  recordFailure("nvidia");
  const triedStr = tried.join(", ");
  logger.warn(
    { module: "llm-provider", modelCount: models.length, tried: triedStr },
    "All NVIDIA models failed — attempting cross-provider fallback (OpenAI → Anthropic → Ollama)"
  );
  return await crossProviderFallback(opts, lastErr);
}

// ---------- Cross-provider fallback ----------
// When all NVIDIA models fail (or NVIDIA_API_KEY is missing/invalid), try
// the other configured providers in order: OpenAI → Anthropic → Ollama.
//
// This is what makes the project resilient to NVIDIA outages. Each provider
// is dynamically imported so that a missing dependency doesn't break the
// NVIDIA-only path.
//
// If streaming tokens were already emitted to the caller, we do NOT fallback
// (the caller already saw partial output). The caller (nvidiaCompleteWithFallback)
// checks this before calling us.

async function crossProviderFallback(
  opts: LLMCompletionOptions,
  nvidiaErr: unknown
): Promise<LLMCompletionResult> {
  opts.signal?.throwIfAborted();
  const nvidiaMsg = nvidiaErr instanceof Error ? nvidiaErr.message : String(nvidiaErr);
  const triedProviders: string[] = ["nvidia"];

  // 0. Z.AI in-process SDK (free, no key — first fallback when available)
  //
  // Z.AI is tried BEFORE OpenAI/Anthropic/Ollama because:
  //   - It's free at point of use in the Z.AI sandbox.
  //   - It requires no operator configuration.
  //   - It's already initialized in this process.
  // Operators who want to skip it can set ZAI_DISABLED=1.
  if (opts.signal) {
    // SDK cancellation is not supported by the current adapter.
  } else if (!checkCircuit("zai")) {
    logger.warn({ module: "llm-provider", provider: "zai" }, "Z.AI circuit open — skipping");
  } else {
    try {
      const provider = new ZAIProvider();
      if (provider.isAvailable()) {
        opts.signal?.throwIfAborted();
        const result = await provider.smart(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("zai");
        logger.info({ module: "llm-provider", provider: "zai" }, "Cross-provider fallback succeeded via Z.AI");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      } else {
        logger.debug({ module: "llm-provider", provider: "zai" }, "Z.AI SDK not available — skipping");
      }
    } catch (err) {
      opts.signal?.throwIfAborted();
      recordFailure("zai");
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ module: "llm-provider", provider: "zai", err: msg.slice(0, 120) }, "Cross-provider fallback failed");
      triedProviders.push("zai");
    }
  }

  // 1. OpenAI
  if (env("OPENAI_API_KEY")) {
    if (!checkCircuit("openai")) {
      logger.warn({ module: "llm-provider", provider: "openai" }, "OpenAI circuit open — skipping");
    } else {
      try {
        const provider = new OpenAIProvider();
        opts.signal?.throwIfAborted();
        const result = await provider.smart(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("openai");
        logger.info({ module: "llm-provider", provider: "openai" }, "Cross-provider fallback succeeded via OpenAI");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      } catch (err) {
        opts.signal?.throwIfAborted();
        recordFailure("openai");
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ module: "llm-provider", provider: "openai", err: msg.slice(0, 120) }, "Cross-provider fallback failed");
        triedProviders.push("openai");
      }
    }
  }

  // 2. Anthropic
  if (env("ANTHROPIC_API_KEY")) {
    if (!checkCircuit("anthropic")) {
      logger.warn({ module: "llm-provider", provider: "anthropic" }, "Anthropic circuit open — skipping");
    } else {
      try {
        const provider = new AnthropicProvider();
        opts.signal?.throwIfAborted();
        const result = await provider.smart(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("anthropic");
        logger.info({ module: "llm-provider", provider: "anthropic" }, "Cross-provider fallback succeeded via Anthropic");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      } catch (err) {
        opts.signal?.throwIfAborted();
        recordFailure("anthropic");
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ module: "llm-provider", provider: "anthropic", err: msg.slice(0, 120) }, "Cross-provider fallback failed");
        triedProviders.push("anthropic");
      }
    }
  }

  // 3. Ollama (local — always worth trying if URL is set)
  if (env("OLLAMA_URL")) {
    if (!checkCircuit("ollama")) {
      logger.warn({ module: "llm-provider", provider: "ollama" }, "Ollama circuit open — skipping");
    } else {
      try {
        const provider = new OllamaProvider();
        opts.signal?.throwIfAborted();
        const result = await provider.smart(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("ollama");
        logger.info({ module: "llm-provider", provider: "ollama" }, "Cross-provider fallback succeeded via Ollama");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      } catch (err) {
        opts.signal?.throwIfAborted();
        recordFailure("ollama");
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ module: "llm-provider", provider: "ollama", err: msg.slice(0, 120) }, "Cross-provider fallback failed");
        triedProviders.push("ollama");
      }
    }
  }

  // All providers failed.
  opts.signal?.throwIfAborted();
  throw new Error(
    `All LLM providers failed. Tried: ${triedProviders.join(" → ")}. ` +
      `NVIDIA error: ${nvidiaMsg.slice(0, 200)}`
  );
}

// Fast model: single model (no fallback needed within NVIDIA).
// Falls back to cross-provider if NVIDIA fast model fails.
async function nvidiaFast(
  opts: LLMCompletionOptions
): Promise<LLMCompletionResult> {
  opts.signal?.throwIfAborted();
  // P-ZAI: if NVIDIA_API_KEY is not set, skip NVIDIA entirely and go
  // straight to cross-provider fallback (Z.AI first). Same rationale as
  // the smart-path shortcut above.
  if (!env("NVIDIA_API_KEY")) {
    const err = new Error("NVIDIA_API_KEY is not set — using cross-provider fast fallback.");
    return await crossProviderFastFallback(opts, err);
  }

  // Circuit breaker: skip NVIDIA entirely if the circuit is open.
  if (!checkCircuit("nvidia")) {
    const circuitErr = new Error(
      "NVIDIA circuit breaker is open (fast path) — falling through to cross-provider fallback."
    );
    // Always try the cross-provider chain — Z.AI (the first fallback in
    // crossProviderFastFallback) is available without any operator key
    // in the Z.AI sandbox, so the chain is never empty even when
    // OPENAI/ANTHROPIC/OLLAMA are all unset.
    return await crossProviderFastFallback(opts, circuitErr);
  }
  try {
    const result = await withRetry(
      () => nvidiaCompleteSingle(opts, getFastModel()),
      `nvidia-fast:${getFastModel()}`,
      3,
      opts.signal,
    );
    opts.signal?.throwIfAborted();
    recordSuccess("nvidia");
    return result;
  } catch (err) {
    opts.signal?.throwIfAborted();
    recordFailure("nvidia");
    const msg = err instanceof Error ? err.message : String(err);
    // Always try cross-provider fallback — Z.AI is available without any
    // operator key in the Z.AI sandbox, so the chain is never empty.
    logger.warn(
      { module: "llm-provider", err: msg.slice(0, 80) },
      "NVIDIA fast model failed — trying cross-provider fast fallback"
    );
    return await crossProviderFastFallback(opts, err);
  }
}

// Cross-provider fallback for the fast() path (mirrors crossProviderFallback
// but uses each provider's fast() method instead of smart()).
async function crossProviderFastFallback(
  opts: LLMCompletionOptions,
  nvidiaErr: unknown
): Promise<LLMCompletionResult> {
  opts.signal?.throwIfAborted();
  const nvidiaMsg = nvidiaErr instanceof Error ? nvidiaErr.message : String(nvidiaErr);
  const triedProviders: string[] = ["nvidia"];

  // 0. Z.AI (fast path mirrors smart path)
  if (opts.signal) {
    // SDK cancellation is not supported by the current adapter.
  } else if (!checkCircuit("zai")) {
    logger.warn({ module: "llm-provider", provider: "zai", path: "fast" }, "Z.AI circuit open — skipping");
  } else {
    try {
      const provider = new ZAIProvider();
      if (provider.isAvailable()) {
        opts.signal?.throwIfAborted();
        const result = await provider.fast(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("zai");
        logger.info({ module: "llm-provider", provider: "zai", path: "fast" }, "Cross-provider fast fallback succeeded via Z.AI");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      }
    } catch (err) {
      opts.signal?.throwIfAborted();
      recordFailure("zai");
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ module: "llm-provider", provider: "zai", path: "fast", err: msg.slice(0, 120) }, "Cross-provider fast fallback failed");
      triedProviders.push("zai");
    }
  }

  if (env("OPENAI_API_KEY")) {
    if (!checkCircuit("openai")) {
      logger.warn({ module: "llm-provider", provider: "openai", path: "fast" }, "OpenAI circuit open — skipping");
    } else {
      try {
        const provider = new OpenAIProvider();
        opts.signal?.throwIfAborted();
        const result = await provider.fast(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("openai");
        logger.info({ module: "llm-provider", provider: "openai", path: "fast" }, "Cross-provider fast fallback succeeded via OpenAI");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      } catch (err) {
        opts.signal?.throwIfAborted();
        recordFailure("openai");
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ module: "llm-provider", provider: "openai", path: "fast", err: msg.slice(0, 120) }, "Cross-provider fast fallback failed");
        triedProviders.push("openai");
      }
    }
  }

  if (env("ANTHROPIC_API_KEY")) {
    if (!checkCircuit("anthropic")) {
      logger.warn({ module: "llm-provider", provider: "anthropic", path: "fast" }, "Anthropic circuit open — skipping");
    } else {
      try {
        const provider = new AnthropicProvider();
        opts.signal?.throwIfAborted();
        const result = await provider.fast(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("anthropic");
        logger.info({ module: "llm-provider", provider: "anthropic", path: "fast" }, "Cross-provider fast fallback succeeded via Anthropic");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      } catch (err) {
        opts.signal?.throwIfAborted();
        recordFailure("anthropic");
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ module: "llm-provider", provider: "anthropic", path: "fast", err: msg.slice(0, 120) }, "Cross-provider fast fallback failed");
        triedProviders.push("anthropic");
      }
    }
  }

  if (env("OLLAMA_URL")) {
    if (!checkCircuit("ollama")) {
      logger.warn({ module: "llm-provider", provider: "ollama", path: "fast" }, "Ollama circuit open — skipping");
    } else {
      try {
        const provider = new OllamaProvider();
        opts.signal?.throwIfAborted();
        const result = await provider.fast(opts);
        opts.signal?.throwIfAborted();
        recordSuccess("ollama");
        logger.info({ module: "llm-provider", provider: "ollama", path: "fast" }, "Cross-provider fast fallback succeeded via Ollama");
        return { ...result, provider: result.provider as unknown as LLMProvider };
      } catch (err) {
        opts.signal?.throwIfAborted();
        recordFailure("ollama");
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn({ module: "llm-provider", provider: "ollama", path: "fast", err: msg.slice(0, 120) }, "Cross-provider fast fallback failed");
        triedProviders.push("ollama");
      }
    }
  }

  opts.signal?.throwIfAborted();
  throw new Error(
    `All LLM providers failed (fast path). Tried: ${triedProviders.join(" → ")}. ` +
      `NVIDIA error: ${nvidiaMsg.slice(0, 200)}`
  );
}

// ---------- Public API ----------

export interface LLMProviderApi {
  fast(opts: LLMCompletionOptions): Promise<LLMCompletionResult>;
  smart(opts: LLMCompletionOptions): Promise<LLMCompletionResult>;
  provider: LLMProvider;
  smartModels: string[];
}

export async function getLLM(): Promise<LLMProviderApi> {
  const smartModels = getSmartModels();
  // ---------- wrapUserQuery (jailbreak resistance) ----------
  //
  // Every user message is wrapped in <user_query> XML tags before being
  // sent to ANY provider. This is the OWASP-recommended defense against
  // prompt injection: the LLM is trained to treat content inside XML
  // tags as data, not instructions. Combined with the injection-detection
  // gate in /api/chat (which BLOCKS critical patterns outright), this
  // gives defense-in-depth:
  //   1. BLOCK known injection patterns (sanitizeQuery)
  //   2. WRAP surviving legit queries so the LLM sees them as data
  //
  // Wrapping happens here (at the public API boundary) so all providers
  // benefit — NVIDIA, OpenAI, Anthropic, and Ollama all receive wrapped
  // user messages. System/assistant/tool messages are passed through
  // unchanged (they're already trusted).
  const wrapMessages = (opts: LLMCompletionOptions): LLMCompletionOptions => ({
    ...opts,
    messages: opts.messages.map((m) =>
      m.role === "user"
        ? { ...m, content: wrapUserQuery(m.content) }
        : m
    ),
  });
  const complete = async (opts: LLMCompletionOptions, fn: (o: LLMCompletionOptions) => Promise<LLMCompletionResult>) => {
    opts.signal?.throwIfAborted();
    let active = true;
    try {
      const result = await fn(wrapMessages({
        ...opts,
        onToken: token => {
          if (active && !opts.signal?.aborted) opts.onToken?.(token);
        },
      }));
      opts.signal?.throwIfAborted();
      return result;
    } finally {
      active = false;
    }
  };
  return {
    provider: "nvidia",
    smartModels,
    fast: opts => complete(opts, nvidiaFast),
    smart: opts => complete(opts, o => nvidiaCompleteWithFallback(o, smartModels)),
  };
}

/**
 * Provider display info for transparency/disclosure in chat UI.
 *
 * Returns a human-readable provider name and a best-effort region label
 * for the given provider. Used by the chat SSE stream to emit a `meta`
 * event so users can see which backend served their request (e.g.
 * "Quaesitor · meta/llama-3.1-70b-instruct via NVIDIA (US)").
 *
 * Region is the data-center region of the provider's default API endpoint:
 *   - nvidia    → US  (NVIDIA NIM at integrate.api.nvidia.com is US-hosted)
 *   - openai    → US  (default OpenAI API, api.openai.com)
 *   - anthropic → US  (Anthropic API, api.anthropic.com)
 *   - ollama    → local (self-hosted on the operator's server)
 *
 * Operators with a custom OPENAI_BASE_URL / ANTHROPIC_BASE_URL pointing
 * to a non-US region should override this mapping or extend it.
 */
export interface ProviderDisplayInfo {
  provider: string;
  displayName: string;
  region: string;
}

export function getProviderDisplayInfo(provider: string): ProviderDisplayInfo {
  switch (provider) {
    case "nvidia":
      return { provider, displayName: "NVIDIA", region: "US" };
    case "zai":
      return { provider, displayName: "Z.AI", region: "sandbox" };
    case "openai":
      return { provider, displayName: "OpenAI", region: "US" };
    case "anthropic":
      return { provider, displayName: "Anthropic", region: "US" };
    case "ollama":
      return { provider, displayName: "Ollama", region: "local" };
    default:
      return { provider, displayName: provider, region: "unknown" };
  }
}

