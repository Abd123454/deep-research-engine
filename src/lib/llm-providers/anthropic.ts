// Anthropic provider — Claude 3.5 Sonnet, Claude 3.5 Haiku.
// Cost: $3/1M input, $15/1M output (sonnet).
// Streaming support via SSE.
import * as Sentry from "@sentry/nextjs";


import type {
  LLMProviderInterface,
  LLMCompletionOptions,
  LLMCompletionResult,
  LLMMessage,
} from "./types";
import { env, envList } from "../env";
import { logger } from "../logger";
import { abortableDelay, withStreamReader } from "../abort-utils";


function isRetryable(msg: string): boolean {
  const m = msg.toLowerCase();
  return m.includes("429") || m.includes("529") || m.includes("overloaded") || m.includes("timeout");
}

function isAuthError(msg: string): boolean {
  const m = msg.toLowerCase();
  return m.includes("401") || m.includes("403") || m.includes("authentication_error");
}

async function withRetry<T>(fn: () => Promise<T>, retries = 1, signal?: AbortSignal): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    signal?.throwIfAborted();
    try {
      const result = await fn();
      signal?.throwIfAborted();
      return result;
    } catch (err) {
      signal?.throwIfAborted();
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (i < retries && isRetryable(msg)) { await abortableDelay(1000, signal); continue; }
      break;
    }
  }
  throw lastErr;
}

export class AnthropicProvider implements LLMProviderInterface {
  name = "anthropic" as const;
  models: string[];
  costPer1MTokens = { input: 3, output: 15 }; // sonnet pricing

  constructor() {
    this.models = envList("ANTHROPIC_MODELS", "claude-3-5-sonnet-20241022,claude-3-5-haiku-20241022");
  }

  isAvailable(): boolean {
    return !!env("ANTHROPIC_API_KEY");
  }

  private get baseUrl(): string {
    return env("ANTHROPIC_BASE_URL", "https://api.anthropic.com");
  }

  // Anthropic API uses a different message format: system prompt is separate.
  private convertMessages(messages: LLMMessage[]): { system: string; messages: { role: string; content: string }[] } {
    const systemParts = messages.filter((m) => m.role === "system").map((m) => m.content);
    const userMessages = messages
      .filter((m) => m.role !== "system")
      .map((m) => ({ role: m.role, content: m.content }));
    return { system: systemParts.join("\n\n"), messages: userMessages };
  }

  private async completeSingle(
    opts: LLMCompletionOptions,
    model: string
  ): Promise<LLMCompletionResult> {
    opts.signal?.throwIfAborted();
    const apiKey = env("ANTHROPIC_API_KEY");
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set.");

    const { system, messages } = this.convertMessages(opts.messages);

    const body: Record<string, unknown> = {
      model,
      max_tokens: opts.maxTokens ?? 2048,
      temperature: opts.temperature ?? 0.4,
      system,
      messages,
      stream: opts.stream ?? false,
    };
    if (opts.json) {
      body.messages = [...messages, { role: "user", content: "Respond with valid JSON only." }];
    }

    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        Accept: opts.stream ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify(body),
      signal: opts.signal,
    });

    opts.signal?.throwIfAborted();
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      opts.signal?.throwIfAborted();
      throw new Error(`Anthropic error (${res.status}): ${text.slice(0, 300)}`);
    }

    if (opts.stream && res.body) {
      let fullContent = "";
      await withStreamReader(res.body, opts.signal, async reader => {
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        opts.signal?.throwIfAborted();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          try {
            const chunk = JSON.parse(trimmed.slice(6)) as {
              type?: string;
              delta?: { text?: string };
            };
            if (chunk.type === "content_block_delta" && chunk.delta?.text) {
              opts.signal?.throwIfAborted();
              fullContent += chunk.delta.text;
              opts.onToken?.(chunk.delta.text);
            }
          } catch (err) {
            opts.signal?.throwIfAborted();
  Sentry.captureException(err);
/* skip */ 
}
        }
      }
      });
      opts.signal?.throwIfAborted();
      const tokens = Math.ceil(fullContent.length / 4);
      const cost = (tokens / 1_000_000) * this.costPer1MTokens.output;
      return { content: fullContent, tokensUsed: tokens, model, provider: "anthropic", cost };
    }

    const data = (await res.json()) as {
      content?: { type: string; text?: string }[];
      usage?: { input_tokens?: number; output_tokens?: number };
    };
    opts.signal?.throwIfAborted();
    const content = data.content?.[0]?.text ?? "";
    const inputTokens = data.usage?.input_tokens ?? 0;
    const outputTokens = data.usage?.output_tokens ?? Math.ceil(content.length / 4);
    const tokensUsed = outputTokens;
    const cost =
      (inputTokens / 1_000_000) * this.costPer1MTokens.input +
      (outputTokens / 1_000_000) * this.costPer1MTokens.output;
    return { content, tokensUsed, model, provider: "anthropic", cost };
  }

  async smart(opts: LLMCompletionOptions): Promise<LLMCompletionResult> {
    let lastErr: unknown;
    for (const model of this.models) {
      opts.signal?.throwIfAborted();
      try {
        return await withRetry(() => this.completeSingle(opts, model), 1, opts.signal);
      } catch (err) {
        opts.signal?.throwIfAborted();
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (isAuthError(msg)) throw new Error(`Anthropic API key invalid. Skipping fallback. Error: ${msg}`);
        logger.warn(
          { module: "anthropic", model, err: msg.slice(0, 100) },
          "Model failed"
        );
      }
    }
    throw new Error(`All Anthropic models failed. Last: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  }

  async fast(opts: LLMCompletionOptions): Promise<LLMCompletionResult> {
    const fastModel = env("ANTHROPIC_FAST_MODEL", this.models[this.models.length - 1] || "claude-3-5-haiku-20241022");
    return withRetry(() => this.completeSingle(opts, fastModel), 3, opts.signal);
  }
}

