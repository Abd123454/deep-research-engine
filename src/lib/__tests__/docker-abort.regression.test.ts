import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
}));
vi.mock("child_process", () => ({ spawn: mocks.spawn, exec: vi.fn() }));
vi.mock("fs/promises", () => ({ mkdir: mocks.mkdir, writeFile: mocks.writeFile, rm: mocks.rm }));

import { runCodeDocker } from "../code-sandbox-docker";
import { CleanupUncertainError } from "../abort-utils";

class MockChild extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => {
    queueMicrotask(() => this.emit("close", null));
    return true;
  });
}

beforeEach(() => {
  mocks.spawn.mockReset();
  mocks.mkdir.mockClear();
  mocks.writeFile.mockClear();
  mocks.rm.mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe("Docker cancellation lifecycle (no Docker daemon)", () => {
  it("aborts before container creation without allocating resources", async () => {
    const ctrl = new AbortController(); ctrl.abort();
    await expect(runCodeDocker("javascript", "code", ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.mkdir).not.toHaveBeenCalled();
  });

  it("never starts a created container if cancelled during create; always removes it", async () => {
    const ctrl = new AbortController();
    const create = new MockChild();
    const remove = new MockChild();
    mocks.spawn.mockImplementationOnce(() => create).mockImplementationOnce(() => {
      queueMicrotask(() => remove.emit("close", 0));
      return remove;
    });
    const pending = runCodeDocker("javascript", "code", ctrl.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(1));
    ctrl.abort();
    expect(create.kill).not.toHaveBeenCalled();
    create.emit("close", 0);
    await rejected;
    const args = mocks.spawn.mock.calls.map(x => x[1] as string[]);
    expect(args.map(x => x[0])).toEqual(["create", "rm"]);
    expect(args[1]).toEqual(["rm", "-f", args[0][args[0].indexOf("--name") + 1]]);
    expect(mocks.rm).toHaveBeenCalledTimes(1);
  });

  it("kills the running CLI, removes the actual container, waits for cleanup", async () => {
    const ctrl = new AbortController();
    const create = new MockChild();
    const run = new MockChild();
    const remove = new MockChild();
    mocks.spawn.mockImplementationOnce(() => { queueMicrotask(() => create.emit("close", 0)); return create; })
      .mockImplementationOnce(() => run).mockImplementationOnce(() => remove);
    const pending = runCodeDocker("javascript", "code", ctrl.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    let settled = false;
    void pending.catch(() => { settled = true; });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    ctrl.abort();
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(3));
    expect(run.kill).toHaveBeenCalledWith("SIGKILL");
    expect(settled).toBe(false);
    expect(mocks.rm).not.toHaveBeenCalled();
    remove.emit("close", 0);
    await rejected;
    expect(mocks.rm).toHaveBeenCalledTimes(1);
  });

  it("does not silently report cancellation as cleanup success if the daemon fails", async () => {
    const ctrl = new AbortController();
    const create = new MockChild();
    const run = new MockChild();
    const remove = new MockChild();
    mocks.spawn.mockImplementationOnce(() => { queueMicrotask(() => create.emit("close", 0)); return create; })
      .mockImplementationOnce(() => run).mockImplementationOnce(() => {
        queueMicrotask(() => { remove.stderr.write("Cannot connect to daemon"); remove.emit("close", 1); });
        return remove;
      });
    const pending = runCodeDocker("javascript", "code", ctrl.signal);
    const rejected = expect(pending).rejects.toBeInstanceOf(CleanupUncertainError);
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    ctrl.abort();
    await rejected;
    expect(mocks.rm).toHaveBeenCalledTimes(1);
  });
});
