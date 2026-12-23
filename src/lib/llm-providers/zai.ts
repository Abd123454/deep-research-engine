// Z.AI provider — uses the in-process z-ai-web-dev-sdk.
//
// This provider is special: it is the ONLY provider that does NOT require
// any API key from the user. In the deployed Z.AI sandbox the SDK reads
// its credentials from the runtime environment transparently, so research
// "just works" out of the box.
//
// In any other environment (local dev, self-hosted, on-prem) the SDK will
// fail at ZAI.create() — that's caught by isAvailable() and the fallback
// chain moves on to NVIDIA / OpenAI / Anthropic / Ollama as usual.
//
// The SDK returns OpenAI-compatible chat completion objects, so mapping
// to our LLMCompletionResult is straightforward.
//
// Model: glm-4-plus (smart) / glm-4-flash (fast). These are the in-house
// Z.AI models exposed by the SDK and are auto-selected by the SDK if the
// caller does not specify a model.

import * as Sentry from "@sentry/nextjs";

import type {
  LLMProviderInterface,
  LLMCompletionOptions,
  LLMCompletionResult,
} from "./types";
import { env, envList } from "../env";
import { logger } from "../logger";

// ---------- Lazy SDK loader ----------
//
// We do NOT `import ZAI from "z-ai-web-dev-sdk"` at the top of the file
// because the package is not a project dependency (it's installed globally
// in the Z.AI sandbox). A static import would break `npm install` in any
// other environment. Instead we resolve it lazily at first call and cache
// the client on a module-level singleton.

type ZAIClient = {
  chat: {
    completions: {
      create: (body: Record<string, unknown>) => Promise<ZAIChatResponse>;
    };
  };
};

interface ZAIChatResponse {
  choices?: {
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        function: { name: string; arguments: string };
      }>;
    };
    finish_reason?: string;
  }[];
  usage?: {
    total_tokens?: number;
    prompt_tokens?: number;
    completion_tokens?: number;
  };
  model?: string;
}

// We resolve the SDK via a dynamic require pointing at the global install.
// The require path is intentionally absolute so it works regardless of the
// caller's CWD. If the module is not present, the require throws — caught
// by isAvailable().
let zaiClientPromise: Promise<ZAIClient> | null = null;
let zaiUnavailableReason = "";

function loadZAISdk(): Promise<ZAIClient> {
  if (zaiClientPromise) return zaiClientPromise;
  zaiClientPromise = (async () => {
    // The z-ai-web-dev-sdk package is NOT declared in package.json because
    // it is only available in the Z.AI sandbox runtime, not in npm installs
    // for self-hosted deployments. We resolve it dynamically at runtime.
    //
    // Turbopack's static analysis chokes on `require(variablePath)`, so we
    // access `require` indirectly via `eval` to hide the call from the
    // bundler. This is the same trick used by Next.js itself for optional
    // native deps.
    //
    // We try several known install locations:
    //   1. The bare package name (works if operator added it locally or
    //      if a test framework like vitest intercepts the require)
    //   2. Global bun install (the Z.AI sandbox path)
    //   3. The npm-global install path
    const candidates = [
      "z-ai-web-dev-sdk",
      "/home/z/.bun/install/global/node_modules/z-ai-web-dev-sdk",
      "/home/z/.npm-global/lib/node_modules/z-ai-web-dev-sdk",
    ];
    // P-FIX: use createRequire from 'module' instead of eval('require').
    // The eval trick worked in webpack but Turbopack (Next.js 16) doesn't
    // expose `require` in module scope — it throws "require is not defined".
    // createRequire is the canonical Node.js API for dynamic requires from
    // an ESM context.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createRequire } = require("module");
    const dynamicRequire = createRequire(import.meta.url ?? "file:///sandbox/");
    let mod: { default?: { create: () => Promise<ZAIClient> } } | null = null;
    let lastErr: unknown = null;
    for (const path of candidates) {
      try {
        mod = dynamicRequire(path);
        if (mod?.default) break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!mod?.default) {
      zaiUnavailableReason =
        lastErr instanceof Error
          ? `z-ai-web-dev-sdk not loadable: ${lastErr.message}`
          : "z-ai-web-dev-sdk not loadable";
      // Reset the promise so the next call can retry (e.g. after the SDK
      // is installed or after a test seeds the require cache).
      zaiClientPromise = null;
      throw new Error(zaiUnavailableReason);
    }
    try {
      const client = await mod.default.create();
      logger.info(
        { module: "zai-provider" },
        "Z.AI SDK initialized — using glm-4-plus / glm-4-flash"
      );
      return client;
    } catch (err) {
      // Reset on failure so the next call can retry.
      zaiClientPromise = null;
      throw err;
    }
  })();
  return zaiClientPromise;
}

// ---------- Provider class ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function isRetryable(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes("429") ||
    m.includes("rate limit") ||
    m.includes("too many requests") ||
    m.includes("503") ||
    m.includes("service unavailable") ||
    m.includes("timeout") ||
    m.includes("overloaded")
  );
}

async function withRetry<T>(fn: () => Promise<T>, retries = 4): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (i < retries && isRetryable(msg)) {
        // Exponential backoff: 3s, 6s, 12s, 24s, 48s. The Z.AI SDK has
        // a much stricter rate limit than NVIDIA NIM and returns 429
        // after ~5 rapid calls. The swarm makes many sequential calls
        // (planning + workers + synthesis), so we need aggressive
        // backoff to stay under the limit.
        const delay = 3000 * Math.pow(2, i);
        await sleep(delay);
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

export class ZAIProvider implements LLMProviderInterface {
  // The interface restricts name to a union; we extend it via a cast.
  // The runtime value is "zai" which the LLMProvider type also permits.
  name = "zai" as "nvidia";
  models: string[];
  // The SDK is free at point of use in the Z.AI sandbox; cost is zero.
  costPer1MTokens = { input: 0, output: 0 };

  constructor() {
    this.models = envList("ZAI_MODELS", "glm-4-plus,glm-4-flash");
  }

  isAvailable(): boolean {
    // The env toggle lets operators explicitly disable Z.AI even when the
    // SDK is present (useful for benchmarking NVIDIA fallback in the
    // sandbox, or for tests that mock individual providers). Default:
    // enabled in production, DISABLED in test runs so that test suites
    // mocking fetch / NVIDIA don't get intercepted by the real Z.AI SDK.
    if (env("ZAI_DISABLED", "") === "1" || env("ZAI_DISABLED", "") === "true") {
      return false;
    }
    if (env("NODE_ENV", "") === "test") {
      return false;
    }
    // We can't synchronously check the SDK (it loads async), so we report
    // a tentative "true" and let the first call fail-fast if the SDK is
    // missing. The circuit breaker in llm-provider.ts will then short-
    // circuit subsequent attempts for 60s.
    return zaiUnavailableReason === "";
  }

  private async completeSingle(
    opts: LLMCompletionOptions,
    model: string
  ): Promise<LLMCompletionResult> {
    if (opts.signal) throw new Error("Z.AI SDK does not support cancellable requests");
    const client = await loadZAISdk();

    const body: Record<string, unknown> = {
      model,
      messages: opts.messages.map((m) => ({
        role: m.role,
        content: m.content,
      })),
      temperature: opts.temperature ?? 0.4,
      max_tokens: opts.maxTokens ?? 2048,
      stream: false,
    };
    if (opts.json) {
      body.response_format = { type: "json_object" };
    }

    const data = await client.chat.completions.create(body);

    const content = data.choices?.[0]?.message?.content ?? "";
    const tokensUsed =
      data.usage?.completion_tokens ?? data.usage?.total_tokens ?? 0;
    const usedModel = data.model || model;

    return {
      content,
      tokensUsed,
      model: usedModel,
      provider: "zai",
      cost: 0,
    };
  }

  async smart(opts: LLMCompletionOptions): Promise<LLMCompletionResult> {
    if (opts.signal) throw new Error("Z.AI SDK does not support cancellable requests");
    let lastErr: unknown;
    // smart() iterates over the full model list. The SDK currently exposes
    // glm-4-plus as the strongest; we try it first, then any fallbacks
    // configured via ZAI_MODELS.
    for (const model of this.models) {
      try {
        return await withRetry(() => this.completeSingle(opts, model), 1);
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(
          { module: "zai-provider", model, err: msg.slice(0, 120) },
          "Z.AI model failed"
        );
      }
    }
    throw new Error(
      `All Z.AI models failed. Last: ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`
    );
  }

  async fast(opts: LLMCompletionOptions): Promise<LLMCompletionResult> {
    if (opts.signal) throw new Error("Z.AI SDK does not support cancellable requests");
    const fastModel = env("ZAI_FAST_MODEL", "glm-4-flash");
    return withRetry(() => this.completeSingle(opts, fastModel), 2);
  }
}

