import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getLLM, __resetCircuitStateForTests } from "../llm-provider";
import { clearPromptCache } from "../prompt-cache";
import { OpenAIProvider } from "../llm-providers/openai";
import { AnthropicProvider } from "../llm-providers/anthropic";
import { OllamaProvider } from "../llm-providers/ollama";
import { ZAIProvider } from "../llm-providers/zai";
import { searchWeb } from "../retriever";

const fetchMock = vi.fn();
const messages = [{ role: "user" as const, content: "cancellation regression" }];

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("NVIDIA_API_KEY", "fake");
  vi.stubEnv("OPENAI_API_KEY", "fake");
  vi.stubEnv("ANTHROPIC_API_KEY", "fake");
  vi.stubEnv("OLLAMA_URL", "http://localhost:11434");
  vi.stubEnv("SMART_LLM_MODELS", "test-a,test-b");
  vi.stubEnv("ZAI_DISABLED", "1");
  __resetCircuitStateForTests();
  clearPromptCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("LLM and retriever cancellation", () => {
  it("pre-aborted options start no fetch even with configured fallbacks", async () => {
    const ctrl = new AbortController(); ctrl.abort();
    const llm = await getLLM();
    await expect(llm.fast({ messages, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborting NVIDIA streaming after headers cancels body, unlocks and avoids fallback", async () => {
    const ctrl = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    let requestSignal!: AbortSignal;
    let ready!: () => void;
    const entered = new Promise<void>(r => { ready = r; });
    fetchMock.mockImplementation(async (_url, init) => {
      requestSignal = init.signal;
      ready();
      return new Response(body);
    });
    const llm = await getLLM();
    const onToken = vi.fn();
    const pending = llm.smart({ messages, signal: ctrl.signal, stream: true, onToken });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await entered;
    await vi.waitFor(() => expect(body.locked).toBe(true));
    ctrl.abort();
    await rejected;
    expect(requestSignal.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onToken).not.toHaveBeenCalled();
  });

  it("cancels retry backoff rather than restarting or falling back", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(new Response("busy", { status: 429 }));
    const ctrl = new AbortController();
    const llm = await getLLM();
    const pending = llm.smart({ messages, signal: ctrl.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    ctrl.abort();
    await rejected;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["OpenAI", () => new OpenAIProvider()],
    ["Anthropic", () => new AnthropicProvider()],
    ["Ollama", () => new OllamaProvider()],
  ] as const)("%s cancels stream and never retries another model", async (_name, make) => {
    const ctrl = new AbortController();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    fetchMock.mockResolvedValue(new Response(body));
    const pending = make().smart({ messages, stream: true, signal: ctrl.signal });
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(body.locked).toBe(true));
    ctrl.abort();
    await rejected;
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("does not classify caller abort as a circuit-breaker failure", async () => {
    for (let i = 0; i < 6; i++) {
      const ctrl = new AbortController();
      fetchMock.mockImplementationOnce(async () => {
        ctrl.abort();
        throw ctrl.signal.reason;
      });
      await expect((await getLLM()).smart({ messages, signal: ctrl.signal })).rejects.toMatchObject({ name: "AbortError" });
    }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] })));
    await expect((await getLLM()).fast({ messages })).resolves.toMatchObject({ content: "ok", provider: "nvidia" });
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it("Z.AI does not start an SDK request without a cancellation contract", async () => {
    await expect(new ZAIProvider().fast({ messages, signal: new AbortController().signal })).rejects.toThrow(/cancellable/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts DDG without contacting other search backends", async () => {
    const ctrl = new AbortController();
    fetchMock.mockImplementation(async (_url, init) => {
      expect(init.signal).toBeDefined();
      ctrl.abort();
      throw ctrl.signal.reason;
    });
    await expect(searchWeb("search", 5, ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
