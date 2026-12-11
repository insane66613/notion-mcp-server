import { stableStringify } from "../utils/stable-json.js";
import { canonicalId, type WidgetIntent } from "./protocol.js";

// Pure comparison helpers recovered from the reviewed PR39 parent. No SDK,
// credentials, registry, gateway mutation handlers or provider calls here.
function buildPropertyAliasMap(
  properties: Record<string, { id?: string }> = {}
): { aliases: Map<string, string>; ambiguous: string[] } {
  const decodeId = (value: string): string => {
    try { return decodeURIComponent(value); } catch { return value; }
  };
  const aliases = new Map<string, string>();
  const owners = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const [name, config] of Object.entries(properties)) {
    const rawId = typeof config.id === "string" && config.id.length > 0 ? config.id : name;
    const id = decodeId(rawId);
    for (const alias of new Set([name, rawId, id])) {
      if (owners.has(alias) && owners.get(alias) !== name) {
        ambiguous.add(alias);
      } else {
        owners.set(alias, name);
        aliases.set(alias, id);
      }
    }
  }
  return { aliases, ambiguous: [...ambiguous].sort() };
}

const VIEW_CONFIG_PROPERTY_KEYS = new Set([
  "property",
  "property_id",
  "date_property_id",
  "end_date_property_id",
  "map_by",
  "x_axis_property_id",
  "y_axis_property_id",
  "toggle_column_id",
]);

const RESPONSE_ONLY_CONFIG_KEYS = new Set([
  "property_name",
  "date_property_name",
  "end_date_property_name",
  "map_by_property_name",
]);

function normalizePropertySelectors(
  value: unknown,
  aliases: Map<string, string>,
  keys: ReadonlySet<string>,
  options?: { stripResponseOnly?: boolean; stripReferenceLineIds?: boolean }
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizePropertySelectors(item, aliases, keys, options));
  }
  if (!value || typeof value !== "object") return value;
  const entries: Array<[string, unknown]> = [];
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (options?.stripResponseOnly && RESPONSE_ONLY_CONFIG_KEYS.has(key)) continue;
    if (key === "reference_lines" && Array.isArray(item) && options?.stripReferenceLineIds) {
      entries.push([
        key,
        item.map((line) => {
          if (!line || typeof line !== "object" || Array.isArray(line)) return line;
          const { id: _dropId, ...rest } = line as Record<string, unknown>;
          void _dropId;
          return rest;
        }),
      ]);
      continue;
    }
    entries.push([
      key,
      keys.has(key) && typeof item === "string"
        ? (aliases.get(item) ?? item)
        : normalizePropertySelectors(item, aliases, keys, options),
    ]);
  }
  return Object.fromEntries(entries);
}

function canonicalViewFilter(
  filter: unknown,
  aliases: Map<string, string>
): string {
  return stableStringify(normalizePropertySelectors(filter ?? null, aliases, new Set(["property"])));
}

function canonicalViewSorts(
  sorts: unknown,
  aliases: Map<string, string>
): string {
  if (sorts == null || (Array.isArray(sorts) && sorts.length === 0)) return stableStringify(null);
  // An unexpected non-array response is unverified, not an empty sort list.
  // Preserve its shape so an explicit caller sort cannot falsely match it.
  if (!Array.isArray(sorts)) return stableStringify(sorts);
  // A provider may omit a requested timestamp sort from saved readback.
  // That is not evidence of matching order: preserve timestamp identity and
  // direction as supplied, and let missing readback remain unverified.
  return stableStringify(normalizePropertySelectors(sorts, aliases, new Set(["property"])));
}

// Normalize Dashboard quick filters by property selector, independent of
// Notion name/ID spelling. Any unexpected shape stays visibly unmatched.
function canonicalQuickFilters(value: unknown, aliases: Map<string, string>): string {
  if (value == null) return stableStringify([]);
  if (typeof value !== "object" || Array.isArray(value))
    return stableStringify({ malformed_quick_filters: value });
  const entries = Object.entries(value as Record<string, unknown>)
    .map(([property, condition]) =>
      canonicalViewFilter({ property, condition }, aliases)).sort();
  return stableStringify(entries);
}

function normalizedViewConfiguration(configuration: unknown, aliases: Map<string, string>): unknown {
  return normalizePropertySelectors(configuration ?? null, aliases, VIEW_CONFIG_PROPERTY_KEYS, {
    stripResponseOnly: true,
    stripReferenceLineIds: true,
  });
}

// Saved views may include provider defaults and metadata not supplied by the
// caller. Compare requested keys only, at every nested object level. Missing
// requested fields and changed requested values still fail closed.
function projectRequestedShape(saved: unknown, requested: unknown): unknown {
  if (Array.isArray(requested)) {
    if (!Array.isArray(saved)) return saved;
    // Configuration arrays are ordered, caller-controlled values (including
    // chart reference lines). Ignore provider-added object keys within items,
    // not additional/reordered/duplicate items without evidence they are defaults.
    if (saved.length !== requested.length) return saved;
    return saved.map((item, i) => projectRequestedShape(item, requested[i]));
  }
  if (requested !== null && typeof requested === "object" && !Array.isArray(requested)) {
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return saved;
    return Object.fromEntries(Object.keys(requested).map((key) => [
      key, projectRequestedShape((saved as Record<string, unknown>)[key],
        (requested as Record<string, unknown>)[key]),
    ]));
  }
  return saved;
}

function viewConfigurationMatches(saved: unknown, requested: unknown,
  aliases: Map<string, string>): boolean {
  const normalizedRequested = normalizedViewConfiguration(requested, aliases);
  const normalizedSaved = normalizedViewConfiguration(saved, aliases);
  return stableStringify(projectRequestedShape(normalizedSaved, normalizedRequested)) ===
    stableStringify(normalizedRequested);
}


export type LayoutFailure = "not_dashboard" | "dashboard_layout_unavailable" | "dashboard_full" | "invalid_dashboard_row" | "dashboard_row_full" | "dashboard_widget_conflict";
export type DashboardLayout = readonly (readonly string[])[];
const object = (v: unknown): Record<string, unknown> | undefined => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
export function inspectDashboardLayout(raw: unknown, expectedId: string): { ok: true; rows: DashboardLayout } | { ok: false; code: LayoutFailure } {
  const parent = object(raw);
  if (!parent || canonicalId(parent.id) !== expectedId) return { ok: false, code: "dashboard_layout_unavailable" };
  if (parent.type !== "dashboard") return { ok: false, code: "not_dashboard" };
  const rows = object(parent.configuration)?.rows;
  if (!Array.isArray(rows) || rows.length > 12) return { ok: false, code: "dashboard_layout_unavailable" };
  const seen = new Set<string>();
  const result: string[][] = [];
  for (const row of rows) {
    const items = object(row)?.widgets;
    if (!Array.isArray(items) || items.length > 4) return { ok: false, code: "dashboard_layout_unavailable" };
    const ids: string[] = [];
    for (const item of items) {
      const id = canonicalId(object(item)?.view_id);
      if (!id || seen.has(id)) return { ok: false, code: "dashboard_layout_unavailable" };
      seen.add(id); ids.push(id);
      if (seen.size > 12) return { ok: false, code: "dashboard_layout_unavailable" };
    }
    result.push(ids);
  }
  return { ok: true, rows: result };
}
export function checkWidgetCapacity(rows: DashboardLayout, placement: WidgetIntent["placement"]): LayoutFailure | undefined {
  if (rows.reduce((total, row) => total + row.length, 0) >= 12) return "dashboard_full";
  if (placement?.type === "existing_row") {
    if (!rows[placement.row_index]) return "invalid_dashboard_row";
    if (rows[placement.row_index].length >= 4) return "dashboard_row_full";
  }
  if (placement?.type === "new_row" && placement.row_index !== undefined && placement.row_index > rows.length) return "invalid_dashboard_row";
}
export function widgetPlacementMatches(rows: DashboardLayout, id: string, placement: WidgetIntent["placement"]): boolean {
  const index = rows.findIndex(row => row.includes(id));
  if (index < 0) return false;
  if (placement?.row_index !== undefined && index !== placement.row_index) return false;
  if (placement?.type === "new_row" && rows[index].length !== 1) return false;
  return true;
}
// Preserve precise legacy diagnostics without exposing native provider data.
export function widgetSettingsRefusal(saved: unknown, intent: WidgetIntent, rawProperties?: unknown): string | undefined {
  const child = object(saved);
  if (!child) return "dashboard_widget_conflict";
  const needsSchema = intent.filter !== undefined && intent.filter !== null || intent.sorts !== undefined || intent.quick_filters !== undefined || intent.configuration !== undefined;
  const properties = object(rawProperties);
  if (needsSchema && (!properties || Object.keys(properties).length === 0 || Object.values(properties).some(p => typeof object(p)?.id !== "string"))) return "view_filter_schema_unavailable";
  const { aliases, ambiguous } = buildPropertyAliasMap((properties ?? {}) as Record<string, {id?: string}>);
  if (ambiguous.length) return "dashboard_widget_property_alias_ambiguous";
  // Preserve the existing comparison predicates and report the actual first drifted field.
  if (canonicalViewFilter(child.filter, aliases) !== canonicalViewFilter(intent.filter, aliases)) return "dashboard_widget_conflict_filter";
  if (canonicalViewSorts(child.sorts, aliases) !== canonicalViewSorts(intent.sorts, aliases)) return "dashboard_widget_conflict_sorts";
  if (canonicalQuickFilters(child.quick_filters, aliases) !== canonicalQuickFilters(intent.quick_filters, aliases)) return "dashboard_widget_conflict_quick_filters";
  if (intent.configuration !== undefined && !viewConfigurationMatches(child.configuration, intent.configuration, aliases)) return "dashboard_widget_conflict_configuration";
  return undefined;
}
export function widgetSettingsMatch(saved: unknown, intent: WidgetIntent, rawProperties?: unknown): boolean {
  return widgetSettingsRefusal(saved, intent, rawProperties) === undefined;
}
