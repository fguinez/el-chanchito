import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLookupRunner } from "@/lib/location-search";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("createLookupRunner", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("reports pending until the lookup settles and returns its result", async () => {
    const events: boolean[] = [];
    const runner = createLookupRunner((pending) => events.push(pending));
    const lookup = deferred<string>();

    const result = runner.run(() => lookup.promise);
    lookup.resolve("Ciudad Ficticia");

    expect(await result).toBe("Ciudad Ficticia");
    expect(events).toEqual([true, false]);
  });

  it("drops a lookup that outlives the timeout and clears pending", async () => {
    const events: boolean[] = [];
    const runner = createLookupRunner((pending) => events.push(pending), 1000);

    const result = runner.run(() => new Promise<string>(() => {}));
    await vi.advanceTimersByTimeAsync(1000);

    expect(await result).toBeNull();
    expect(events).toEqual([true, false]);
  });

  it("stays pending through a replacement and drops the older result", async () => {
    const events: boolean[] = [];
    const runner = createLookupRunner((pending) => events.push(pending));
    const older = deferred<string>();
    const newer = deferred<string>();

    const first = runner.run(() => older.promise);
    const second = runner.run(() => newer.promise);
    older.resolve("old");
    newer.resolve("new");

    expect([await first, await second]).toEqual([null, "new"]);
    expect(events).toEqual([true, true, false]);
  });

  it("cancel aborts the lookup and clears pending once", async () => {
    const events: boolean[] = [];
    const runner = createLookupRunner((pending) => events.push(pending));
    let signal: AbortSignal | undefined;

    const result = runner.run((s) => {
      signal = s;
      return new Promise<string>(() => {});
    });
    runner.cancel();
    runner.cancel();

    expect(await result).toBeNull();
    expect(signal?.aborted).toBe(true);
    expect(events).toEqual([true, false]);
  });

  it("returns null when the lookup fails", async () => {
    const runner = createLookupRunner(() => {});

    const result = await runner.run(() => Promise.reject(new Error("Photon answered 503")));

    expect(result).toBeNull();
  });
});
