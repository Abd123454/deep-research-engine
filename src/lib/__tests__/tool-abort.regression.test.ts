import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ runCode: vi.fn(), searchWeb: vi.fn(), device: vi.fn() }));
vi.mock("../code-sandbox", () => ({ runCode: mocks.runCode }));
vi.mock("../retriever", () => ({ searchWeb: mocks.searchWeb }));
vi.mock("../device-control", () => ({ executeDeviceAction: mocks.device, isDeviceAction: () => true }));

import { executeToolCall } from "../agent-tools";

beforeEach(() => { vi.clearAllMocks(); });
describe("tool dispatcher cancellation", () => {
  it("does not invoke a tool when the signal is already aborted", async () => {
    const ctrl = new AbortController(); ctrl.abort();
    await expect(executeToolCall({ tool: "web_search", params: { query: "q" } }, ctrl.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.searchWeb).not.toHaveBeenCalled();
  });
  it("passes the exact signal and rejects late tool output", async () => {
    const ctrl = new AbortController();
    mocks.searchWeb.mockImplementation(async () => { ctrl.abort(); return []; });
    await expect(executeToolCall({ tool: "web_search", params: { query: "q" } }, ctrl.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.searchWeb).toHaveBeenCalledWith("q", 5, ctrl.signal);
  });
  it("blocks synchronous device execution in a cancellable run", async () => {
    const result = await executeToolCall({ tool: "device_control", params: { action: "system_info" } }, new AbortController().signal);
    expect(result.success).toBe(false);
    expect(mocks.device).not.toHaveBeenCalled();
  });
});
