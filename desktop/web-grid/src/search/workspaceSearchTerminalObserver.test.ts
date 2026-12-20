import { afterEach, describe, expect, it, vi } from "vitest";
import type { SearchStatus } from "@/contracts/generated/workbench";
import { observeWorkspaceSearchTerminal } from "./workspaceSearchTerminalObserver";

const searchStatus = (state: SearchStatus["state"], generation: number): SearchStatus => ({
  state,
  generation,
  checkpoint: null,
  processed: 0,
  total: state === "building" ? 2 : 0,
  errorCode: null,
});

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("observeWorkspaceSearchTerminal", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects an invalid starting generation without publishing a misleading state", async () => {
    const publish = vi.fn();
    await expect(observeWorkspaceSearchTerminal({
      acceptedGeneration: 4.5, initial: searchStatus("building", 4), budgetMs: 1_000,
      timeoutCode: "timeout", ownsLifecycle: () => true, readStatus: vi.fn(), publishObservation: publish,
    })).rejects.toThrow("workspace_search.generation_mismatch");
    expect(publish).not.toHaveBeenCalled();
  });

  it("retains the bridge rejection and releases its pending deadline timer", async () => {
    vi.useFakeTimers({ now: 0 });
    const failure = new Error("workspace_search.storage_failed");
    const publish = vi.fn();
    const observation = observeWorkspaceSearchTerminal({
      acceptedGeneration: 4, initial: searchStatus("building", 4), budgetMs: 1_000,
      timeoutCode: "timeout", ownsLifecycle: () => true,
      readStatus: vi.fn().mockRejectedValue(failure), publishObservation: publish,
    });
    const rejected = expect(observation).rejects.toBe(failure);
    await vi.advanceTimersByTimeAsync(250);
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    expect(publish).toHaveBeenCalledOnce();
  });

  it("stops before the first poll when the workspace is replaced", async () => {
    vi.useFakeTimers({ now: 0 });
    let active = true;
    const readStatus = vi.fn();
    const observation = observeWorkspaceSearchTerminal({
      acceptedGeneration: 4, initial: searchStatus("building", 4), budgetMs: 1_000,
      timeoutCode: "timeout", ownsLifecycle: () => active, readStatus, publishObservation: vi.fn(),
    });
    active = false;
    await vi.advanceTimersByTimeAsync(250);
    expect(await observation).toBeNull();
    expect(readStatus).not.toHaveBeenCalled();
  });

  it("fails at the lifecycle deadline when a status request never settles", async () => {
    vi.useFakeTimers({ now: 0 });
    const pendingStatus = deferred<SearchStatus>();
    const publishObservation = vi.fn();
    const observation = observeWorkspaceSearchTerminal({
      acceptedGeneration: 8,
      initial: searchStatus("building", 8),
      budgetMs: 1_000,
      timeoutCode: "workspace_search.test_terminal_timeout",
      ownsLifecycle: () => true,
      readStatus: () => pendingStatus.promise,
      publishObservation,
    });

    const rejection = expect(observation).rejects.toThrow(
      "workspace_search.test_terminal_timeout",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(publishObservation).toHaveBeenCalledTimes(1);

    pendingStatus.resolve(searchStatus("degraded", 8));
    await vi.runAllTimersAsync();
    expect(publishObservation).toHaveBeenCalledTimes(1);
  });

  it("does not start a status request after the lifecycle deadline", async () => {
    vi.useFakeTimers({ now: 0 });
    const readStatus = vi.fn(async () => searchStatus("degraded", 8));
    const observation = observeWorkspaceSearchTerminal({
      acceptedGeneration: 8,
      initial: searchStatus("building", 8),
      budgetMs: 100,
      timeoutCode: "workspace_search.test_terminal_timeout",
      ownsLifecycle: () => true,
      readStatus,
      publishObservation: vi.fn(),
    });

    const rejection = expect(observation).rejects.toThrow(
      "workspace_search.test_terminal_timeout",
    );
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(readStatus).not.toHaveBeenCalled();
  });
});
