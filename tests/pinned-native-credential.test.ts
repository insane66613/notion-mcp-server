import { afterEach, describe, expect, it, vi } from "vitest";
import { authProvider } from "../src/services/auth.js";
import {
  currentPinnedNotionToken, getClient, getClientForToken,
  withPinnedNotionCredential, withNativeProofSignal,
} from "../src/services/notion.js";

afterEach(() => vi.restoreAllMocks());

describe("protected Dashboard credential pin", () => {
  it("pins both authenticated reads and the later mutation to one token", async () => {
    const getToken = vi.spyOn(authProvider, "getToken")
      .mockResolvedValueOnce("scoped-account-A").mockResolvedValue("scoped-account-B");
    let pinnedClient;
    await withPinnedNotionCredential(async () => {
      expect(await currentPinnedNotionToken()).toBe("scoped-account-A");
      pinnedClient = await getClient();
      expect(pinnedClient).toBe(getClientForToken("scoped-account-A"));
      expect(await getClient()).toBe(pinnedClient);
      expect(getToken).toHaveBeenCalledTimes(1);
    });
    expect(await currentPinnedNotionToken()).toBe("scoped-account-B");
    expect(await getClient()).not.toBe(pinnedClient);
  });
  it("does not propagate a canceled proof signal into a later request", async () => {
    const controller = new AbortController();
    await withNativeProofSignal(controller.signal, async () => {
      expect(controller.signal.aborted).toBe(false);
    });
    controller.abort(new Error("test abort"));
    await expect(withNativeProofSignal(controller.signal, async () => "unexpected"))
      .rejects.toThrow("test abort");
  });
});
