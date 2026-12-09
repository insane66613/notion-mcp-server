import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { initOperations } from "../src/operations/index.js";
import { dispatch } from "../src/dispatch/index.js";
// Test-only injection: exercise legacy queue/readback logic with a synthetic
// admitted widget gate. Production guard and missing-approval tests stay real.
vi.mock("../src/coordination/widget-runtime-attestation.js", async () => {
  const testGate = await import("./fixtures/mock-approved-widget-guard.js");
  return {
    guardedDashboardWidgetCreate: testGate.fakeAuthorizedWidgetCreate,
    getProtectedDashboardWidgetLedger: testGate.fakeOperatorLedger,
  };
});

import { APIErrorCode, APIResponseError } from "../src/utils/notion-sdk-runtime.js";

const stub = {
  dataSources: { retrieve: vi.fn() },
  views: { retrieve: vi.fn(), create: vi.fn() },
};
vi.mock("../src/services/notion.js", () => ({ getClient: async () => stub }));
beforeAll(async () => { await initOperations(); });
beforeEach(() => {
  stub.dataSources.retrieve.mockReset();
  stub.views.retrieve.mockReset();
  stub.views.create.mockReset();
});

function fixture(dashboardId: string) {
  const request = { view_id: dashboardId, data_source_id: "source-uncertain",
    name: "Potential Duplicate", type: "table" };
  const widget = { id: "reconciled-view", name: request.name,
    type: "table", data_source_id: request.data_source_id,
    dashboard_view_id: dashboardId, filter: null };
  let present = false;
  stub.views.retrieve.mockImplementation(async ({ view_id }) =>
    view_id === dashboardId
      ? { id: dashboardId, type: "dashboard", configuration: {
          rows: present ? [{ widgets: [{ view_id: widget.id }] }] : [],
        } }
      : widget);
  return { request, widget, showCreated: () => { present = true; } };
}

describe("unknown-outcome Dashboard creation fencing", () => {
  it("holds after a lost ensure response and blocks raw create_view bypass", async () => {
    const { request, showCreated } = fixture("dash-uncertain-ensure-1");
    stub.views.create.mockRejectedValueOnce(new Error("transport reset after write"));
    const first = await dispatch("ensure_dashboard_widget", request);
    expect(first).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    const second = await dispatch("ensure_dashboard_widget", request);
    const raw = await dispatch("create_view", request);
    expect(second).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    expect(raw).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    showCreated();
    const resolved = await dispatch("ensure_dashboard_widget", request);
    expect(resolved).toMatchObject({ ok: true, data: {
      action: "existing", widget: { id: "reconciled-view" }, verified: true,
    } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    stub.views.create.mockResolvedValueOnce({ id: "new-view",
      name: request.name, type: request.type, dashboard_view_id: request.view_id });
    const explicitNew = await dispatch("create_view", request);
    expect(explicitNew).toMatchObject({ ok: false,
      error: { code: "dashboard_widget_verification_pending" } });
    expect(stub.views.create).toHaveBeenCalledTimes(2);
  });

  it("holds raw create_view unknown response against both creation routes", async () => {
    const { request, showCreated } = fixture("dash-uncertain-raw-2");
    stub.views.create.mockRejectedValueOnce(new Error("ambiguous HTTP timeout"));
    const first = await dispatch("create_view", request);
    expect(first).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    const nextRaw = await dispatch("create_view", request);
    const nextEnsure = await dispatch("ensure_dashboard_widget", request);
    expect(nextRaw).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    expect(nextEnsure).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    showCreated();
    const reconciled = await dispatch("ensure_dashboard_widget", request);
    expect(reconciled).toMatchObject({ ok: true, data: {
      action: "existing", verified: true,
    } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
});

describe("known-ID and definitive rejection reconciliation", () => {
  it("retains raw create ID while Dashboard membership lags", async () => {
    const { request, showCreated } = fixture("dash-raw-lag-known-3");
    stub.views.create.mockResolvedValueOnce({
      id: "reconciled-view", name: request.name, type: request.type,
      dashboard_view_id: request.view_id,
    });
    const raw = await dispatch("create_view", request);
    expect(raw).toMatchObject({ ok: false,
      error: { code: "dashboard_widget_verification_pending" } });
    const immediateEnsure = await dispatch("ensure_dashboard_widget", request);
    const immediateRaw = await dispatch("create_view", request);
    expect(immediateEnsure).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    expect(immediateRaw).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
    showCreated();
    const reconciled = await dispatch("ensure_dashboard_widget", request);
    expect(reconciled).toMatchObject({ ok: true, data: {
      action: "existing", verified: true, widget: { id: "reconciled-view" },
    } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it("does not confuse a different visible ID with the raw pending ID", async () => {
    const { request, showCreated } = fixture("dash-raw-wrong-id-4");
    stub.views.create.mockResolvedValueOnce({
      id: "raw-unique-id", name: request.name, type: request.type,
      dashboard_view_id: request.view_id,
    });
    expect(await dispatch("create_view", request)).toMatchObject({ ok: false,
      error: { code: "dashboard_widget_verification_pending" } });
    showCreated(); // Same-name child "reconciled-view", NOT "raw-unique-id".
    const result = await dispatch("ensure_dashboard_widget", request);
    expect(result).toMatchObject({ ok: false, error: {
      code: "dashboard_widget_verification_pending",
    } });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it.each(["create_view", "ensure_dashboard_widget"] as const)(
    "does not strand a definitive SDK validation rejection from %s", async (op) => {
      const { request } = fixture("dash-definitive-" + op);
      const rejection = new APIResponseError({
        code: APIErrorCode.ValidationError, status: 400,
        message: "Synthetic validation rejection", headers: new Headers(),
        rawBodyText: '{"code":"validation_error"}',
        additional_data: undefined, request_id: undefined,
      });
      stub.views.create.mockRejectedValueOnce(rejection);
      const first = await dispatch(op, request);
      expect(first.ok).toBe(false);
      expect(first.error?.code).not.toBe("dashboard_widget_verification_pending");
      stub.views.create.mockResolvedValueOnce({
        id: "new-widget", name: request.name, type: request.type,
        data_source_id: request.data_source_id, dashboard_view_id: request.view_id,
      });
      const second = await dispatch(op, request);
      expect(second).toMatchObject({ ok: false,
        error: { code: "dashboard_widget_verification_pending" } });
      expect(stub.views.create).toHaveBeenCalledTimes(2);
    },
  );
});

describe("definitive SDK view-creation rejection matrix", () => {
  it.each([
    ["create_view", 401, APIErrorCode.Unauthorized],
    ["ensure_dashboard_widget", 401, APIErrorCode.Unauthorized],
    ["create_view", 403, APIErrorCode.RestrictedResource],
    ["ensure_dashboard_widget", 403, APIErrorCode.RestrictedResource],
    ["create_view", 404, APIErrorCode.ObjectNotFound],
    ["ensure_dashboard_widget", 404, APIErrorCode.ObjectNotFound],
    ["create_view", 429, APIErrorCode.RateLimited],
    ["ensure_dashboard_widget", 429, APIErrorCode.RateLimited],
    ["create_view", 529, APIErrorCode.ServiceOverload],
    ["ensure_dashboard_widget", 529, APIErrorCode.ServiceOverload],
  ] as const)("clears the hold only for definitive %s SDK rejection %i", async (op, status, code) => {
    const { request } = fixture(`dash-sdk-definitive-${op}-${status}`);
    stub.views.create.mockRejectedValueOnce(new APIResponseError({
      code, status, message: "Synthetic definitive rejection",
      headers: new Headers(), rawBodyText: "{}",
      additional_data: undefined, request_id: undefined,
    }));
    const first = await dispatch(op, request);
    expect(first.ok).toBe(false);
    expect(first.error?.code).not.toBe("dashboard_widget_verification_pending");
    stub.views.create.mockResolvedValueOnce({ id: "eventually-created", name: request.name,
      type: request.type, data_source_id: request.data_source_id, dashboard_view_id: request.view_id });
    expect(await dispatch(op, request)).toMatchObject({ ok: false,
      error: { code: "dashboard_widget_verification_pending" } });
    expect(stub.views.create).toHaveBeenCalledTimes(2);
  });
});


describe("uncertain SDK and foreign view-creation errors", () => {
  it.each([
    ["create_view", 429, APIErrorCode.ValidationError],
    ["ensure_dashboard_widget", 429, APIErrorCode.ValidationError],
    ["create_view", 529, APIErrorCode.ValidationError],
    ["ensure_dashboard_widget", 529, APIErrorCode.ValidationError],
  ] as const)("retains an unresolved %s hold for mismatched HTTP %i", async (op, status, code) => {
    const { request } = fixture(`dash-sdk-mismatch-${op}-${status}`);
    stub.views.create.mockRejectedValueOnce(new APIResponseError({
      code, status, message: "Synthetic status/code mismatch",
      headers: new Headers(), rawBodyText: "{}",
      additional_data: undefined, request_id: undefined,
    }));
    expect(await dispatch(op, request)).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    expect(await dispatch(op, request)).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });

  it.each(["create_view", "ensure_dashboard_widget"] as const)(
    "does not trust a foreign status-400 object in %s", async (op) => {
      const { request } = fixture(`dash-sdk-foreign-${op}`);
      stub.views.create.mockRejectedValueOnce({ status: 400, code: "validation_error" });
      expect(await dispatch(op, request)).toMatchObject({
        ok: false, error: { code: "dashboard_widget_verification_pending" },
      });
      expect(await dispatch(op, request)).toMatchObject({
        ok: false, error: { code: "dashboard_widget_verification_pending" },
      });
      expect(stub.views.create).toHaveBeenCalledTimes(1);
    },
  );
});


describe("mismatched genuine SDK rejection pairings fail closed", () => {
  it.each([
    ["create_view", 400, APIErrorCode.Unauthorized],
    ["ensure_dashboard_widget", 400, APIErrorCode.Unauthorized],
    ["create_view", 401, APIErrorCode.ValidationError],
    ["ensure_dashboard_widget", 401, APIErrorCode.ValidationError],
    ["create_view", 403, APIErrorCode.ObjectNotFound],
    ["ensure_dashboard_widget", 403, APIErrorCode.ObjectNotFound],
    ["create_view", 404, APIErrorCode.RateLimited],
    ["ensure_dashboard_widget", 404, APIErrorCode.RateLimited],
  ] as const)("preserves unknown result for %s mismatch HTTP %i", async (op, status, code) => {
    const { request } = fixture(`dash-pair-mismatch-${op}-${status}`);
    const sensitive = "SECRET_TOKEN_IN_RAW_PROVIDER_BODY";
    stub.views.create.mockRejectedValueOnce(new APIResponseError({
      code, status,
      message: "provider message containing " + sensitive,
      headers: new Headers({ authorization: sensitive }),
      rawBodyText: JSON.stringify({ secret: sensitive, url: "https://internal.invalid" }),
      additional_data: undefined, request_id: undefined,
    }));
    const first = await dispatch(op, request);
    expect(first).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    const exposed = JSON.stringify(first);
    expect(exposed).not.toContain(sensitive);
    expect(exposed).not.toContain("internal.invalid");
    expect(await dispatch(op, request)).toMatchObject({
      ok: false, error: { code: "dashboard_widget_verification_pending" },
    });
    expect(stub.views.create).toHaveBeenCalledTimes(1);
  });
});