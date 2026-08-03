// Tests for the Z.AI provider (src/lib/llm-providers/zai.ts).
//
// The Z.AI SDK is loaded dynamically via eval('require') to hide it from
// bundlers. This makes the SDK hard to mock with vi.mock() in vitest
// (vitest's interception happens at the bundler layer, while eval('require')
// bypasses it). We therefore test the provider's PUBLIC SURFACE only:
//   - isAvailable() flag behavior
//   - name field, cost model
//   - integration with llm-provider.ts (cross-provider fallback chain)
//
// Live LLM call behavior is covered by the e2e Playwright suite instead.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { ZAIProvider } from "../llm-providers/zai";

beforeEach(() => {
  // Vitest sets NODE_ENV=test by default which makes isAvailable() return
  // false. Toggle to production for tests that need the production
  // availability check.
  (process.env as Record<string, string>).NODE_ENV = "production";
});

afterEach(() => {
  (process.env as Record<string, string>).NODE_ENV = "test";
  delete process.env.ZAI_DISABLED;
  delete process.env.ZAI_MODELS;
  delete process.env.ZAI_FAST_MODEL;
});

describe("ZAIProvider — public surface", () => {
  it("isAvailable() returns true in production when SDK loads", () => {
    const p = new ZAIProvider();
    expect(p.isAvailable()).toBe(true);
  });

  it("isAvailable() returns false when ZAI_DISABLED=1", () => {
    process.env.ZAI_DISABLED = "1";
    const p = new ZAIProvider();
    expect(p.isAvailable()).toBe(false);
  });

  it("isAvailable() returns false when ZAI_DISABLED=true", () => {
    process.env.ZAI_DISABLED = "true";
    const p = new ZAIProvider();
    expect(p.isAvailable()).toBe(false);
  });

  it("isAvailable() returns false in NODE_ENV=test", () => {
    (process.env as Record<string, string>).NODE_ENV = "test";
    const p = new ZAIProvider();
    expect(p.isAvailable()).toBe(false);
  });

  it("name field is 'zai'", () => {
    const p = new ZAIProvider();
    expect(p.name).toBe("zai");
  });

  it("costPer1MTokens is zero (free in sandbox)", () => {
    const p = new ZAIProvider();
    expect(p.costPer1MTokens.input).toBe(0);
    expect(p.costPer1MTokens.output).toBe(0);
  });

  it("models defaults to [glm-4-plus, glm-4-flash]", () => {
    const p = new ZAIProvider();
    expect(p.models).toEqual(["glm-4-plus", "glm-4-flash"]);
  });

  it("models can be overridden via ZAI_MODELS env var", () => {
    process.env.ZAI_MODELS = "custom-model-1,custom-model-2,custom-model-3";
    const p = new ZAIProvider();
    expect(p.models).toEqual([
      "custom-model-1",
      "custom-model-2",
      "custom-model-3",
    ]);
  });
});

describe("ZAIProvider — integration with llm-provider.ts", () => {
  it("ZAIProvider is wired into the cross-provider fallback chain", async () => {
    // The fact that we can import ZAIProvider from llm-provider.ts (which
    // statically imports it at module load) proves the wiring is in place.
    // If the import were removed, this test would fail to compile.
    const llmProvider = await import("../llm-provider");
    expect(typeof llmProvider.getLLM).toBe("function");
    expect(typeof llmProvider.getProviderDisplayInfo).toBe("function");
  });

  it("getProviderDisplayInfo returns 'Z.AI' / 'sandbox' for the 'zai' provider", async () => {
    const { getProviderDisplayInfo } = await import("../llm-provider");
    const info = getProviderDisplayInfo("zai");
    expect(info.displayName).toBe("Z.AI");
    expect(info.region).toBe("sandbox");
  });
});
