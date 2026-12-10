import { Client, APIResponseError } from "../utils/notion-sdk-runtime.js";
import { DefinitiveWidgetRejection } from "../coordination/widget-create-protocol.js";
import { compileWhere, type PropertyTypes } from "../schema/filter-dsl.js";
import { asSdk, type CreateViewBody } from "../utils/notion-types.js";
import { canonicalId, WidgetWhereResolutionError, type WidgetIntent } from "./protocol.js";
import type { ServiceProvider } from "./service.js";
import { inspectDashboardLayout, checkWidgetCapacity, widgetPlacementMatches, widgetSettingsMatch, widgetSettingsRefusal } from "./legacy-widget-readback.js";

const sameId = (a: unknown, b: unknown) => !!canonicalId(a) && canonicalId(a) === canonicalId(b);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const logicalName = (value: string) => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const needsProperties = (intent: WidgetIntent) => intent.filter !== undefined && intent.filter !== null || intent.sorts !== undefined || intent.quick_filters !== undefined || intent.configuration !== undefined;

// Source-only adapter. The separately attested SCM host must supply the
// isolated integration credential; do not call with the gateway credential.
// No global account selection, inherited token or generic SDK accessor.
export function createServiceOwnedNotionProvider(credential: string): ServiceProvider {
  if (typeof credential !== "string" || !credential.trim()) throw Error("missing service credential");
  const client = new Client({ auth: credential, retry: false, timeoutMs: 15_000, logger: () => {},
    fetch: async (url, init) => {
      const target = new URL(url), method = init?.method?.toUpperCase(), route = target.pathname;
      const allowed = (method === "GET" && (route === "/v1/users/me" || /^\/v1\/(views|data_sources)\/[a-f0-9-]{32,36}$/i.test(route))) ||
        (method === "POST" && route === "/v1/views");
      if (target.origin !== "https://api.notion.com" || target.username || target.password || target.search || target.hash || !allowed) throw Error("service provider route denied");
      return fetch(target, { method, headers: init?.headers, body: init?.body, redirect: "error", signal: AbortSignal.timeout(15_000) });
    },
  });
  const properties = async (intent: WidgetIntent, force = false): Promise<unknown> => {
    if (!force && !needsProperties(intent)) return undefined;
    const source = record(await client.dataSources.retrieve({ data_source_id: intent.data_source_id }));
    if (!source || !sameId(source.id, intent.data_source_id)) throw Error("source identity mismatch");
    const props = record(source.properties);
    if (!props || !Object.keys(props).length || Object.values(props).some(p => typeof record(p)?.id !== "string" || typeof record(p)?.type !== "string")) throw Error("source schema unavailable");
    return props;
  };
  const inspectTarget = async (intent: WidgetIntent) => {
    try {
      const layout = inspectDashboardLayout(await client.views.retrieve({view_id:intent.view_id}),intent.view_id);
      if(!layout.ok)return {code:layout.code} as const;
      const capacity=checkWidgetCapacity(layout.rows,intent.placement);
      let matching:{id:string;widget:Record<string,unknown>}|undefined;
      for(const id of layout.rows.flat()){
        let widget:Record<string,unknown>|undefined;
        try{widget=record(await client.views.retrieve({view_id:id}));}
        catch{return {code:capacity??"dashboard_layout_unavailable"} as const;}
        if(!widget||!sameId(widget.id,id)||!sameId(widget.dashboard_view_id,intent.view_id)||typeof widget.name!=="string")
          return {code:capacity??"dashboard_layout_unavailable"} as const;
        if(logicalName(widget.name)!==logicalName(intent.name))continue;
        if(matching||widget.name!==intent.name||widget.type!==intent.type||!sameId(widget.data_source_id,intent.data_source_id)||!widgetPlacementMatches(layout.rows,id,intent.placement))
          return {code:"dashboard_widget_conflict"} as const;
        matching={id,widget};
      }
      return {matching,capacity};
    }catch{return {code:"dashboard_layout_unavailable"} as const;}
  };
  const verifyDetail=async(id:string,intent:WidgetIntent):Promise<boolean|string>=>{
    const [childRaw,parentRaw]=await Promise.all([client.views.retrieve({view_id:id}),client.views.retrieve({view_id:intent.view_id})]);
    const child=record(childRaw);
    if(!child||!sameId(child.id,id)||!sameId(child.dashboard_view_id,intent.view_id))return false;
    const layout=inspectDashboardLayout(parentRaw,intent.view_id);
    if(!layout.ok||!widgetPlacementMatches(layout.rows,canonicalId(id)!,intent.placement))return false;
    if(!sameId(child.data_source_id,intent.data_source_id)||child.name!==intent.name||child.type!==intent.type)return "dashboard_widget_conflict";
    try{return widgetSettingsRefusal(child,intent,await properties(intent))??true;}catch{return false;}
  };

  return Object.freeze({
    identity: () => client.users.me({}),
    reconcileVerified: true as const,
    resolveWhere: async (intent: WidgetIntent, where: Readonly<Record<string, unknown>>) => {
      // No schema inference or fallback: only authenticated source properties.
      let raw: unknown;
      try { raw = await properties(intent, true); }
      catch { throw new WidgetWhereResolutionError("view_filter_schema_unavailable"); }
      try {
        const schema = Object.assign(Object.create(null), raw) as PropertyTypes;
        const filter = compileWhere(where, schema);
        if (filter === undefined) throw Error("empty typed filter");
        return { ...intent, filter };
      } catch { throw new WidgetWhereResolutionError("where_compile_error"); }
    },
    preflightTyped: async(intent:WidgetIntent)=>{
      const target=await inspectTarget(intent);
      return target.code??(!target.matching?target.capacity:undefined);
    },
    beforeCreate: async (intent: WidgetIntent) => {
      const target=await inspectTarget(intent);
      if(target.code)return target.code;
      if(target.matching){
        let schema:unknown;
        try{schema=await properties(intent);}catch{return "view_filter_schema_unavailable";}
        const refusal=widgetSettingsRefusal(target.matching.widget,intent,schema);
        return refusal??{existingProviderId:target.matching.id};
      }
      if(target.capacity)return target.capacity;
      try{await properties(intent);}catch{return "view_filter_schema_unavailable";}
      return undefined;
    },

    createWidget: async (intent: WidgetIntent) => {
      try {
        const created = await client.views.create(asSdk<CreateViewBody>(intent));
        return created.id;
      } catch (err) {
        // Pinned SDK 5.32.0, retry:false; official status/retry guidance
        // permits these exact rejections. Never infer no-write from a
        // timeout, foreign error, mismatched code, or unknown response body.
        if(err instanceof APIResponseError){
          const pairs = {400:"validation_error",401:"unauthorized",403:"restricted_resource",404:"object_not_found",429:"rate_limited",529:"service_overload"} as const;
          const code = pairs[err.status as keyof typeof pairs];
          if(code && code === err.code){
            try {
              const body = record(JSON.parse(err.body));
              if(body?.object==="error" && body.code===code && body.status===err.status)
                return new DefinitiveWidgetRejection(code);
            } catch {}
          }
        }
        throw err;
      }
    },
    verifyWidget: async(id:string,intent:WidgetIntent)=>await verifyDetail(id,intent)===true,
    verifyWidgetDetail: verifyDetail,
  });
}