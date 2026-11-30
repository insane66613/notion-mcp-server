import { describe, expect, it, vi } from "vitest";
import { startFetchableHttp } from "./fetchable-http.js";

describe("Fetch-compatible loopback test setup", () => {
  it("closes a blocked binding and retries only the bad-port rejection", async () => {
    const blocked = { port: 1719, close: vi.fn(async () => {}) };
    const safe = { port: 49152, close: vi.fn(async () => {}) };
    const start = vi.fn().mockResolvedValueOnce(blocked).mockResolvedValueOnce(safe);
    const probe = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed", { cause: new Error("bad port") }))
      .mockResolvedValueOnce(new Response("ok"));
    expect(await startFetchableHttp(start, probe)).toBe(safe);
    expect(start).toHaveBeenCalledTimes(2);
    expect(blocked.close).toHaveBeenCalledTimes(1);
    expect(safe.close).not.toHaveBeenCalled();
  });

  it("closes the binding and propagates unrelated network errors", async () => {
    const handle = { port: 49152, close: vi.fn(async () => {}) };
    const start = vi.fn(async () => handle);
    const error = new TypeError("fetch failed", { cause: new Error("connection refused") });
    const probe = vi.fn<typeof fetch>().mockRejectedValue(error);
    await expect(startFetchableHttp(start, probe)).rejects.toBe(error);
    expect(start).toHaveBeenCalledTimes(1);
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});
