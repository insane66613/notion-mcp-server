import { z } from "zod";
import { register } from "./registry.js";
import { getClient } from "../services/notion.js";
import { tryHandler } from "../utils/handler.js";
import { notionId } from "../schema/id.js";

function decodePropId(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

register({
  name: "inspect_relations",
  access: "read",
  domain: "data_sources",
  description:
    "Inspect single-direction and dual_property relations plus rollups on a data source or specific page, using complete paginated relation retrieval and reporting missing/inaccessible vs empty provenance.",
  batchable: false,
  schema: z.object({
    data_source_id: notionId().optional(),
    page_id: notionId().optional(),
    max_items_per_relation: z.number().int().min(1).max(2000).default(500),
  }).refine((v) => Boolean(v.data_source_id || v.page_id), {
    message: "Provide data_source_id or page_id.",
  }),
  example: { data_source_id: "<data-source-id>" },
  handler: tryHandler(async ({ data_source_id, page_id, max_items_per_relation }) => {
    const notion = await getClient();
    const schemaSummary: Array<{
      name: string;
      id: string;
      decoded_id: string;
      kind: "relation" | "rollup";
      relation_mode?: "single_property" | "dual_property";
      target_data_source_id?: string;
      synced_property_name?: string;
      rollup_function?: string;
    }> = [];

    if (data_source_id) {
      const ds = (await notion.dataSources.retrieve({ data_source_id })) as {
        properties?: Record<string, Record<string, unknown>>;
      };
      for (const [name, prop] of Object.entries(ds.properties ?? {})) {
        const id = String(prop.id ?? name);
        if (prop.type === "relation") {
          const rel = (prop.relation ?? {}) as Record<string, unknown>;
          const mode = rel.dual_property ? "dual_property" : "single_property";
          const dual = (rel.dual_property ?? {}) as Record<string, unknown>;
          schemaSummary.push({
            name,
            id,
            decoded_id: decodePropId(id),
            kind: "relation",
            relation_mode: mode,
            target_data_source_id: typeof rel.data_source_id === "string" ? rel.data_source_id : undefined,
            synced_property_name:
              typeof dual.synced_property_name === "string"
                ? dual.synced_property_name
                : typeof rel.synced_property_name === "string"
                  ? rel.synced_property_name
                  : undefined,
          });
        } else if (prop.type === "rollup") {
          const r = (prop.rollup ?? {}) as Record<string, unknown>;
          schemaSummary.push({
            name,
            id,
            decoded_id: decodePropId(id),
            kind: "rollup",
            rollup_function: typeof r.function === "string" ? r.function : undefined,
          });
        }
      }
    }

    const pageRelations: Record<
      string,
      {
        status: "complete" | "truncated" | "empty" | "inaccessible";
        ids: string[];
        has_more: boolean;
        error?: string;
      }
    > = {};

    if (page_id) {
      const page = (await notion.pages.retrieve({ page_id })) as {
        properties?: Record<string, { id: string; type: string; relation?: Array<{ id: string }>; has_more?: boolean }>;
      };
      for (const [name, prop] of Object.entries(page.properties ?? {})) {
        if (prop.type !== "relation") continue;
        const inlineIds = (prop.relation ?? []).map((r) => r.id);
        if (!prop.has_more && inlineIds.length < 25) {
          pageRelations[name] = {
            status: inlineIds.length === 0 ? "empty" : "complete",
            ids: inlineIds,
            has_more: false,
          };
          continue;
        }
        try {
          const collected: string[] = [];
          const seenCursors = new Set<string>();
          let cursor: string | undefined;
          let incompleteReason: string | undefined;
          let upstreamHasMore = false;
          do {
            const itemRes = (await notion.pages.properties.retrieve({
              page_id,
              property_id: prop.id,
              page_size: Math.min(100, max_items_per_relation - collected.length),
              ...(cursor ? { start_cursor: cursor } : {}),
            })) as {
              object?: string;
              results?: Array<{ relation?: { id?: string } }>;
              has_more?: boolean;
              next_cursor?: string | null;
            };
            if (itemRes.object !== "list" || !Array.isArray(itemRes.results) ||
                typeof itemRes.has_more !== "boolean") {
              incompleteReason = "invalid_relation_page";
              break;
            }
            let omittedRows = false;
            for (const row of itemRes.results) {
              // The provider may return more rows than the requested page size.
              // Enforce the caller's local bound even on an over-delivered page.
              if (collected.length >= max_items_per_relation) {
                omittedRows = true;
                break;
              }
              if (typeof row?.relation?.id !== "string" || !row.relation.id.trim()) {
                incompleteReason = "invalid_relation_item";
                break;
              }
              collected.push(row.relation.id);
            }
            if (incompleteReason) break;
            upstreamHasMore = itemRes.has_more || omittedRows;
            if (!upstreamHasMore || collected.length >= max_items_per_relation) break;
            const next = itemRes.next_cursor;
            if (typeof next !== "string" || !next.trim() || seenCursors.has(next)) {
              incompleteReason = "missing_or_repeated_cursor";
              break;
            }
            seenCursors.add(next);
            cursor = next;
          } while (true);
          const capped = upstreamHasMore && collected.length >= max_items_per_relation;
          const truncated = capped || incompleteReason !== undefined;
          pageRelations[name] = {
            status: truncated ? "truncated" : collected.length === 0 ? "empty" : "complete",
            ids: collected,
            has_more: truncated,
            ...(incompleteReason ? { error: incompleteReason } : {}),
          };
        } catch (err) {
          pageRelations[name] = {
            status: "inaccessible",
            ids: inlineIds,
            has_more: true,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    }

    return {
      ok: true,
      data: {
        provenance: { data_source_id, page_id, retrieved_at: new Date().toISOString() },
        schema_summary: schemaSummary,
        ...(page_id ? { page_relations: pageRelations } : {}),
      },
    };
  }),
});

register({
  name: "build_relation_graph",
  access: "read",
  domain: "data_sources",
  description:
    "Query a canonical data source and project its rows and relations into a graph-compatible { nodes, edges, provenance, completeness } payload without mutating authoritative records.",
  batchable: false,
  schema: z.object({
    data_source_id: notionId(),
    relation_properties: z.array(z.string()).optional().describe("Restrict graph edges to named relation properties."),
    page_limit: z.number().int().min(1).max(200).default(100),
    paginate_relations: z.boolean().default(true),
  }),
  example: { data_source_id: "<data-source-id>", page_limit: 50 },
  handler: tryHandler(async ({ data_source_id, relation_properties, page_limit, paginate_relations }) => {
    const notion = await getClient();
    const queryRes = (await notion.dataSources.query({
      data_source_id,
      page_size: Math.min(100, page_limit),
    })) as {
      results?: Array<{
        id: string;
        properties: Record<string, { id: string; type: string; title?: Array<{ plain_text?: string }>; relation?: Array<{ id: string }>; has_more?: boolean }>;
      }>;
      has_more?: boolean;
    };

    const nodes = new Map<string, { id: string; label: string; group: string }>();
    const edges: Array<{ source: string; target: string; label: string; relation_property_id: string }> = [];
    const truncated_relations: Array<{ page_id: string; property: string; reason: string }> = [];
    const rows = (queryRes.results ?? []).slice(0, page_limit);

    for (const row of rows) {
      let label = row.id;
      for (const prop of Object.values(row.properties)) {
        if (prop.type === "title" && Array.isArray(prop.title)) {
          label = prop.title.map((t) => t.plain_text ?? "").join("") || row.id;
          break;
        }
      }
      nodes.set(row.id, { id: row.id, label, group: data_source_id });

      for (const [propName, prop] of Object.entries(row.properties)) {
        if (prop.type !== "relation") continue;
        if (relation_properties?.length && !relation_properties.includes(propName)) continue;
        let targets = (prop.relation ?? []).map((r) => r.id);
        if (prop.has_more && paginate_relations) {
          try {
            const full: string[] = [];
            let cursor: string | undefined;
            let count = 0;
            do {
              const pRes = (await notion.pages.properties.retrieve({
                page_id: row.id,
                property_id: prop.id,
                page_size: 100,
                ...(cursor ? { start_cursor: cursor } : {}),
              })) as { object?: string; results?: Array<{ relation?: { id?: string } }>; has_more?: boolean; next_cursor?: string | null };
              if (pRes.object !== "list") break;
              for (const item of pRes.results ?? []) {
                if (item.relation?.id) full.push(item.relation.id);
              }
              cursor = pRes.has_more && pRes.next_cursor ? pRes.next_cursor : undefined;
              count += 1;
            } while (cursor && count < 10);
            targets = full;
            if (cursor) {
              truncated_relations.push({ page_id: row.id, property: propName, reason: "pagination_limit_reached" });
            }
          } catch {
            truncated_relations.push({ page_id: row.id, property: propName, reason: "inaccessible" });
          }
        } else if (prop.has_more) {
          truncated_relations.push({ page_id: row.id, property: propName, reason: "inline_cap_25" });
        }

        for (const targetId of targets) {
          if (!nodes.has(targetId)) {
            nodes.set(targetId, { id: targetId, label: `Ref:${targetId.slice(0, 8)}`, group: "external_target" });
          }
          edges.push({
            source: row.id,
            target: targetId,
            label: propName,
            relation_property_id: prop.id,
          });
        }
      }
    }

    return {
      ok: true,
      data: {
        nodes: [...nodes.values()],
        edges,
        provenance: {
          canonical_data_source_id: data_source_id,
          retrieved_at: new Date().toISOString(),
          row_count: rows.length,
        },
        completeness: {
          rows_truncated: Boolean(queryRes.has_more),
          truncated_relations,
          complete: !queryRes.has_more && truncated_relations.length === 0,
        },
      },
    };
  }),
});
