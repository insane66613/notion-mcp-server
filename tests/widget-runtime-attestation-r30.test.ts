import { describe, expect, it, vi } from "vitest";
import {
  getProtectedDashboardWidgetLedger,
  guardedDashboardWidgetCreate,
} from "../src/coordination/widget-runtime-attestation.js";

describe("R30 protected widget runtime admission", () => {
  it("never treats an arbitrary environment path as a trusted durable ledger", () => {
    const prior = process.env.NOTION_WIDGET_LEDGER_PATH;
    try {
      process.env.NOTION_WIDGET_LEDGER_PATH = "C:/Users/untrusted/widget.sqlite";
      expect(getProtectedDashboardWidgetLedger()).toBeUndefined();
    } finally {
      if (prior === undefined) delete process.env.NOTION_WIDGET_LEDGER_PATH;
      else process.env.NOTION_WIDGET_LEDGER_PATH = prior;
    }
  });

  it("fails closed before identity lookup or creation without an independently attested ledger", async () => {
    const me = vi.fn();
    const create = vi.fn();
    const verify = vi.fn();
    const result = await guardedDashboardWidgetCreate({
      client: { users: { me } } as never,
      ledger: getProtectedDashboardWidgetLedger(),
      intent: { view_id: "unknown", name: "unsafe" },
      create,
      verify,
    });
    expect(result).toEqual({ kind: "hold", reason: "ledger_unavailable" });
    expect(me).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
  });
});
