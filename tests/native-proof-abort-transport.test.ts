import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
const transport = vi.hoisted(() => ({ calls: 0, aborted: 0, active: 0 }));
vi.mock("node-fetch", () => ({
  default: vi.fn((_url: unknown, init: { signal?: AbortSignal }) => {
    transport.calls += 1;
    transport.active += 1;
    return new Promise((_resolve, reject) => {
      const abort = () => {
        transport.aborted += 1;
        transport.active -= 1;
        reject(new Error("test transport aborted"));
      };
      if (init.signal?.aborted) abort();
      else init.signal?.addEventListener("abort", abort, { once: true });
    });
  }),
}));
import { getClientForToken, withNativeProofSignal } from "../src/services/notion.js";
afterEach(() => { vi.unstubAllEnvs(); transport.calls = 0; transport.aborted = 0; transport.active = 0; });
it("cancels the actual SDK fetch and does not retry or leave a pending request", async () => {
  vi.stubEnv("NOTION_MCP_IDEMPOTENCY_STATE_PATH", "X:/tests/isolated-ledger-path.json");
  const controller = new AbortController();
  const client = getClientForToken("nonsecret-mocked-test-token");
  const nativeRequest = withNativeProofSignal(controller.signal, async () => {
    await client.views.retrieve({ view_id: randomUUID() });
  });
  setTimeout(() => controller.abort(new Error("test absolute deadline")), 150);
  await expect(nativeRequest).rejects.toThrow();
  await new Promise((r) => setTimeout(r, 80));
  expect(transport.calls).toBe(1);
  expect(transport.aborted).toBe(1);
  expect(transport.active).toBe(0);
}, 5_000);
