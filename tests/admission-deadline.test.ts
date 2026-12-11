import { afterEach, describe, expect, it, vi } from "vitest";
import { authProvider } from "../src/services/auth.js";
import { withPinnedNotionCredential } from "../src/services/notion.js";
import { assertAdmissionActive, completeAdmissionWindow, withBoundedAdmission } from "../src/dispatch/admission-deadline.js";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe("absolute protected Dashboard admission deadline", () => {
  it("bounds an unresolved initial credential read before handler execution", async () => {
    vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "80");
    let finishCredential: (token: string) => void = () => {};
    vi.spyOn(authProvider, "getToken").mockImplementation(() =>
      new Promise<string>((resolve) => { finishCredential = resolve; }));
    let invoked = false;
    const start = Date.now();
    await expect(withBoundedAdmission(() =>
      withPinnedNotionCredential(async () => { invoked = true; return true; })
    )).rejects.toMatchObject({ code: "idempotency_admission_deadline_exceeded" });
    expect(Date.now() - start).toBeLessThan(700);
    finishCredential("late-provider-credential");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(invoked).toBe(false);
  });
  it("fences a continuation after an expired queued operation", async () => {
    vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "70");
    let continuation: () => void = () => {};
    const hold = new Promise<void>((resolve) => { continuation = resolve; });
    let mutated = false;
    const timedOut = withBoundedAdmission(async () => {
      await hold;
      assertAdmissionActive();
      mutated = true;
    });
    await expect(timedOut).rejects.toMatchObject({
      code: "idempotency_admission_deadline_exceeded",
    });
    continuation();
    await hold;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mutated).toBe(false);
  });
});

it("disarms the admission deadline before a legitimate longer provider phase", async () => {
  vi.stubEnv("NOTION_MCP_ADMISSION_LOCK_BUDGET_MS", "70");
  const started = Date.now();
  const result = await withBoundedAdmission(async () => {
    assertAdmissionActive();
    completeAdmissionWindow();
    await new Promise((resolve) => setTimeout(resolve, 130));
    assertAdmissionActive();
    return "provider-settled";
  });
  expect(result).toBe("provider-settled");
  expect(Date.now() - started).toBeGreaterThanOrEqual(120);
});
