import { Client } from "../utils/notion-sdk-runtime.js";
import { canonicalId, type WidgetIntent } from "./protocol.js";
import type { ServiceProvider } from "./service.js";

const sameId = (a: unknown, b: unknown) => !!canonicalId(a) && canonicalId(a) === canonicalId(b);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

// Source-only adapter. A future separately attested SCM host must supply the
// isolated integration credential; do not call with the gateway credential.
// No global account selection, inherited environment token or generic SDK
// accessor is exposed. No service startup or credential retrieval here.
export function createServiceOwnedNotionProvider(credential: string): ServiceProvider {
  if (typeof credential !== "string" || !credential.trim()) throw Error("missing service credential");
  const client = new Client({
    auth: credential, retry: false, timeoutMs: 15_000, logger: () => {},
    fetch: async (url, init) => {
      const target = new URL(url);
      const method = init?.method?.toUpperCase();
      const route = target.pathname;
      const allowed = (method === "GET" && (route === "/v1/users/me" ||
        /^\/v1\/views\/[a-f0-9-]{32,36}$/i.test(route))) ||
        (method === "POST" && route === "/v1/views");
      if (target.origin !== "https://api.notion.com" || target.username || target.password ||
          target.search || target.hash || !allowed) throw Error("service provider route denied");
      // No redirect-following, SDK retries or outer retry middleware.
      return fetch(target, { method, headers: init?.headers, body: init?.body,
        redirect: "error", signal: AbortSignal.timeout(15_000) });
    },
  });
  return Object.freeze({
    identity: () => client.users.me({}),
    createWidget: async (intent: WidgetIntent) => {
      const created = await client.views.create({ ...intent });
      return created.id;
    },
    verifyWidget: async (id: string, intent: WidgetIntent) => {
      const [childRaw, parentRaw] = await Promise.all([
        client.views.retrieve({ view_id: id }),
        client.views.retrieve({ view_id: intent.view_id }),
      ]);
      const child = record(childRaw), parent = record(parentRaw);
      if (!child || !parent || !sameId(child.id, id) ||
          !sameId(child.dashboard_view_id, intent.view_id) ||
          !sameId(child.data_source_id, intent.data_source_id) ||
          child.name !== intent.name || child.type !== intent.type ||
          !sameId(parent.id, intent.view_id) || parent.type !== "dashboard") return false;
      const rows = record(parent.configuration)?.rows;
      if (!Array.isArray(rows)) return false;
      let members = 0;
      for (const row of rows) {
        const widgets = record(row)?.widgets;
        if (!Array.isArray(widgets)) return false;
        for (const widget of widgets) if (sameId(record(widget)?.view_id, id)) members++;
      }
      return members === 1;
    },
  });
}
