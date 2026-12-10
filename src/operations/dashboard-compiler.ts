import { z } from "zod";
import { register } from "./registry.js";
import { isOperationAllowed } from "./access.js";
import type { OperationResult } from "./types.js";
import { getClient } from "../services/notion.js";
import { tryHandler } from "../utils/handler.js";
import { asSdk, type CreateViewBody } from "../utils/notion-types.js";
import { notionId } from "../schema/id.js";
import { appendBlockTree } from "../utils/write-blocks.js";
import { stableStringify } from "../utils/stable-json.js";
import { renderVisualComponent, VISUAL_COMPONENT_IDS } from "../visuals/component-registry.js";
import { formatComponentCaption, parseComponentCaption } from "./html-blocks.js";
import { uploadFile, renderTrustedVisualUpload } from "./files.js";
import { beginProtectedMutationPhase, settleProtectedMutationPhase } from "../dispatch/protected-idempotency.js";
import { VIEW_CONFIGURATION_SCHEMA, VIEW_TYPES } from "../schema/view-config.js";

const READ_ONLY_LIMITATIONS = [
  "dashboard.configuration.rows geometry cannot be rearranged or resized programmatically after creation.",
  "Global dashboard filters, conditional formatting rules, database buttons, and custom page-record layouts are unsupported in Notion API 2026-03-11.",
  "Multi-request dashboard application is non-atomic; partial-failure results list every completed step and recovery action.",
] as const;

export const DASHBOARD_TEMPLATES: Record<string, { description: string; theme_color: string }> = {
  executive_kpi: { description: "Top KPI card banner + linked status table + native chart.", theme_color: "blue" },
  legal_chronology: { description: "HOLD banner callout + native tabs (Summary, Chronology HTML, Evidence Graph, Linked Docket).", theme_color: "orange" },
  operations_hub: { description: "Asymmetric navigation columns + workflow status table + progress HTML widget.", theme_color: "green" },
};

const ManifestViewSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  data_source_id: notionId(),
  type: z.enum(VIEW_TYPES),
  mode: z.enum(["linked_database", "dashboard_widget"]).default("linked_database"),
  dashboard_view_id: notionId("view").optional(),
  show_data_source_title: z.boolean().optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
  quick_filters: z.record(z.string(), z.unknown()).optional(),
  sorts: z.array(z.unknown()).optional(),
  configuration: VIEW_CONFIGURATION_SCHEMA.optional(),
});

const ManifestVisualSchema = z.object({
  component_id: z.string().min(1),
  component_type: z.enum(VISUAL_COMPONENT_IDS as [string, ...string[]]),
  version: z.string().default("1.0.0"),
  caption: z.string().optional(),
  stale_after_seconds: z.number().int().min(1).optional(),
  source_ids: z.array(z.string()).optional(),
  props: z.record(z.string(), z.unknown()),
});

const ManifestTabSchema = z.object({
  label: z.string().min(1),
  markdown: z.string().optional(),
});

export const DASHBOARD_MANIFEST_SCHEMA = z.object({
  schema_version: z.literal("1.0").default("1.0"),
  dashboard_id: z.string().min(1),
  title: z.string().min(1),
  template: z.enum(["executive_kpi", "legal_chronology", "operations_hub", "custom"]).default("custom"),
  target_page_id: notionId(),
  theme: z.enum(["auto", "light", "dark"]).default("auto"),
  banner_callout: z
    .object({
      text: z.string().min(1),
      color: z.string().optional(),
    })
    .optional(),
  navigation: z
    .array(z.object({ title: z.string().min(1), target_id: z.string().optional(), badge: z.string().optional() }))
    .optional(),
  tabs: z.array(ManifestTabSchema).optional(),
  visuals: z.array(ManifestVisualSchema).default([]),
  native_views: z.array(ManifestViewSchema).default([]),
});

export type DashboardManifest = z.infer<typeof DASHBOARD_MANIFEST_SCHEMA>;

function validateManifestLogic(manifest: DashboardManifest) {
  const errors: string[] = [];
  const warnings: string[] = [...READ_ONLY_LIMITATIONS];

  const compIds = new Set<string>();
  for (const v of manifest.visuals) {
    if (compIds.has(v.component_id)) {
      errors.push(`Duplicate visual component_id "${v.component_id}".`);
    }
    compIds.add(v.component_id);
    const { rendered, source } = renderTrustedVisualUpload(v.component_type, {
      ...v.props,
      component_id: v.component_id,
      version: v.version,
      theme: manifest.theme,
      source_ids: v.source_ids,
      stale_after_seconds: v.stale_after_seconds,
    });
    if (!rendered.valid) {
      errors.push(`Visual "${v.component_id}" failed validation: ${rendered.warnings.join("; ")}`);
    }
  }

  const viewIds = new Set<string>();
  for (const nv of manifest.native_views) {
    if (viewIds.has(nv.id)) errors.push(`Duplicate native view id "${nv.id}".`);
    viewIds.add(nv.id);
    if (nv.mode === "dashboard_widget" && !nv.dashboard_view_id) {
      errors.push(`Native view "${nv.id}" uses dashboard_widget mode without dashboard_view_id.`);
    }
    if (nv.configuration && nv.configuration.type !== nv.type) {
      errors.push(`Native view "${nv.id}" configuration.type "${nv.configuration.type}" does not match view type "${nv.type}".`);
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

function incompleteDashboardScan(message: string) {
  return { ok: false as const, error: {
    code: "incomplete_dashboard_scan", message,
    fix: "Verify the entire parent block inventory and reconcile before any dashboard write.",
  } };
}

async function inspectPageDashboard(pageId: string) {
  const notion = await getClient();
  const page = (await notion.pages.retrieve({ page_id: pageId })) as Record<string, unknown>;
  const children: Array<Record<string, unknown>> = [];
  const visitedCursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  do {
    if (++pages > 1000) return incompleteDashboardScan("Dashboard inventory exceeded the bounded scan limit.");
    const res = await notion.blocks.children.list({
      block_id: pageId, page_size: 100,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    children.push(...(res.results as Array<Record<string, unknown>>));
    if (res.has_more) {
      const next = res.next_cursor;
      if (typeof next !== "string" || !next.trim() || visitedCursors.has(next)) {
        return incompleteDashboardScan("Notion returned an absent or repeated continuation cursor.");
      }
      visitedCursors.add(next);
      cursor = next;
    } else cursor = undefined;
  } while (cursor);

  const html_components: Array<Record<string, unknown>> = [];
  const linked_databases: Array<{ block_id: string; type: string; has_children?: boolean }> = [];
  const block_counts: Record<string, number> = {};
  const seenComponentIds = new Set<string>();

  for (const blk of children) {
    const t = String(blk.type ?? "unknown");
    block_counts[t] = (block_counts[t] ?? 0) + 1;
    if (t === "embed") {
      const embed = (blk.embed ?? {}) as { caption?: Array<{ plain_text?: string }>; url?: string };
      const cap = (embed.caption ?? []).map((c) => c.plain_text ?? "").join("");
      const parsed = parseComponentCaption(cap);
      if (parsed) {
        if (parsed.component_id && seenComponentIds.has(parsed.component_id)) {
          return { ok: false as const, error: {
            code: "duplicate_dashboard_component",
            message: "Duplicate HTML component IDs detected in the complete dashboard inventory.",
            fix: "Reconcile conflicting embed identities before a dashboard mutation.",
          } };
        }
        if (parsed.component_id) seenComponentIds.add(parsed.component_id);
        html_components.push({
          block_id: blk.id,
          component_id: parsed.component_id,
          version: parsed.version,
          sha256_prefix: parsed.sha256_prefix,
          content_sha256_prefix: parsed.content_sha256_prefix,
          generated_at: parsed.generated_at,
          is_stale: parsed.is_stale,
          url: embed.url,
        });
      }
    }
    if (t === "child_database") {
      linked_databases.push({ block_id: String(blk.id), type: t, has_children: Boolean(blk.has_children) });
    }
  }

  return { ok: true as const, data: {
    page_id: pageId,
    is_locked: Boolean(page.is_locked),
    icon: (page.icon as { type?: string } | null)?.type ?? null,
    total_top_blocks: children.length,
    block_counts,
    html_components,
    linked_databases,
    read_only_notes: READ_ONLY_LIMITATIONS,
  } };
}

register({
  name: "validate_dashboard_manifest",
  access: "read",
  domain: "visuals",
  description:
    "Validate a declarative dashboard manifest (components, native views, templates, sandbox CSP) and report unsupported/read-only Notion API limitations.",
  batchable: false,
  schema: z.object({ manifest: DASHBOARD_MANIFEST_SCHEMA }),
  example: {
    manifest: {
      dashboard_id: "sample",
      title: "Sample Dashboard",
      target_page_id: "<page-id>",
      visuals: [],
      native_views: [],
    },
  },
  handler: tryHandler(async ({ manifest }) => {
    const check = validateManifestLogic(manifest);
    return { ok: true, data: { ...check, templates: Object.keys(DASHBOARD_TEMPLATES) } };
  }),
});

register({
  name: "plan_dashboard",
  access: "read",
  domain: "visuals",
  description:
    "Generate a dry-run execution plan comparing a declarative dashboard manifest against live target page state without writing to Notion.",
  batchable: false,
  schema: z.object({ manifest: DASHBOARD_MANIFEST_SCHEMA }),
  example: {
    manifest: {
      dashboard_id: "sample",
      title: "Sample Dashboard",
      target_page_id: "<page-id>",
      visuals: [],
      native_views: [],
    },
  },
  handler: tryHandler(async ({ manifest }) => {
    const check = validateManifestLogic(manifest);
    if (!check.valid) {
      return {
        ok: false,
        error: {
          code: "manifest_validation_failed",
          message: check.errors.join("; "),
          fix: "Fix manifest validation errors before planning.",
        },
      };
    }
    const inspection = await inspectPageDashboard(manifest.target_page_id);
    if (!inspection.ok) return inspection;
    const live = inspection.data;
    const existingById = new Map(
      live.html_components
        .filter((c) => typeof c.component_id === "string")
        .map((c) => [c.component_id as string, c])
    );

    const steps: Array<{ kind: string; id: string; action: "create" | "update" | "reuse"; reason: string }> = [];
    if (manifest.banner_callout) {
      steps.push({ kind: "callout", id: "banner", action: "create", reason: "Append governance banner callout if absent" });
    }
    if (manifest.tabs?.length) {
      steps.push({ kind: "tabs", id: "tab_container", action: "create", reason: `Append ${manifest.tabs.length}-panel native tab container` });
    }
    for (const v of manifest.visuals) {
      const { rendered, source } = renderTrustedVisualUpload(v.component_type, {
        ...v.props,
        component_id: v.component_id,
        version: v.version,
        theme: manifest.theme,
        source_ids: v.source_ids,
        stale_after_seconds: v.stale_after_seconds,
      });
      const existing = existingById.get(v.component_id);
      if (!existing) {
        steps.push({ kind: "html_visual", id: v.component_id, action: "create", reason: `Upload & embed ${v.component_type} (${rendered.byte_size} B)` });
      } else if (existing.content_sha256_prefix === rendered.metadata.content_sha256?.slice(0, 12) && existing.version === v.version && !existing.is_stale) {
        steps.push({ kind: "html_visual", id: v.component_id, action: "reuse", reason: "Existing embed SHA-256 and version match" });
      } else {
        steps.push({ kind: "html_visual", id: v.component_id, action: "update", reason: "Content/version drift or stale snapshot" });
      }
    }
    for (const nv of manifest.native_views) {
      steps.push({
        kind: "native_view",
        id: nv.id,
        action: "create",
        reason: `Create ${nv.type} via ${nv.mode} against ${nv.data_source_id}`,
      });
    }

    return {
      ok: true,
      data: {
        dashboard_id: manifest.dashboard_id,
        non_atomic: true,
        valid: true,
        steps,
        live_summary: { total_top_blocks: live.total_top_blocks, html_component_count: live.html_components.length },
        warnings: check.warnings,
      },
    };
  }),
});

register({
  name: "apply_dashboard_manifest",
  access: "write",
  domain: "visuals",
  description:
    "Apply a declarative dashboard manifest (callout banner, tabs, HTML components, native linked database views) with readback verification and non-atomic partial-failure reporting.",
  batchable: false,
  schema: z.object({
    manifest: DASHBOARD_MANIFEST_SCHEMA,
    dry_run: z.boolean().optional(),
  }),
  example: {
    manifest: {
      dashboard_id: "sample",
      title: "Sample",
      target_page_id: "<page-id>",
      visuals: [],
      native_views: [],
    },
    dry_run: true,
  },
  handler: tryHandler(async ({ manifest, dry_run }): Promise<OperationResult<unknown>> => {
    const check = validateManifestLogic(manifest);
    if (!check.valid) {
      return {
        ok: false,
        error: { code: "manifest_validation_failed", message: check.errors.join("; "), fix: "Fix manifest errors." },
      };
    }
    if (dry_run) {
      return {
        ok: true,
        data: {
          dry_run: true,
          non_atomic: true,
          planned_visuals: manifest.visuals.length,
          planned_views: manifest.native_views.length,
          warnings: check.warnings,
        },
      };
    }

    // A manifest is not a trusted widget creation adapter. Fail before ANY write
    // rather than routing dashboard_widget CREATE around the durable admission ledger.
    if (manifest.native_views.some((view) => view.mode === "dashboard_widget")) {
      return { ok: false, error: {
        code: "widget_runtime_not_attested",
        message: "Dashboard widget creation requires verified runtime ledger admission, unavailable through apply_dashboard_manifest.",
        fix: "Use a separately verified widget creation path after protected runtime attestation.",
      } };
    }

    // A composite grant does not authorize its nested primitive writes.
    // Evaluate the complete dependency set before the first provider mutation.
    const required = new Set<string>();
    if (manifest.banner_callout || manifest.tabs?.length || manifest.visuals.length || manifest.native_views.length) required.add("append_blocks");
    if (manifest.visuals.length) required.add("upload_file");
    if (manifest.native_views.length) required.add("create_view");
    const denied = [...required].find((operation) => !isOperationAllowed(operation));
    if (denied) return { ok: false, error: {
      code: "operation_not_allowed",
      message: "Dashboard application requires a disabled primitive operation.",
      fix: `Enable ${denied} explicitly or use dry_run.`,
    } };

    const notion = await getClient();
    const completed: Array<{ step: string; id: string; result: unknown }> = [];
    const failed: Array<{ step: string; id: string; error: string }> = [];

    if (manifest.banner_callout) {
      try {
        const res = await appendBlockTree(notion, manifest.target_page_id, [
          {
            object: "block",
            type: "callout",
            callout: {
              rich_text: [{ type: "text", text: { content: manifest.banner_callout.text } }],
              ...(manifest.banner_callout.color ? { color: manifest.banner_callout.color } : {}),
            },
          },
        ]);
        completed.push({ step: "callout", id: "banner", result: { block_id: res[0]?.id } });
      } catch {
        // A rejected write promise may have committed remotely; never disclose raw exception data.
        failed.push({ step: "callout", id: "banner", error: "write_outcome_unverified" });
      }
    }

    if (!failed.length && manifest.tabs?.length) {
      try {
        const res = await appendBlockTree(notion, manifest.target_page_id, [
          {
            object: "block",
            type: "tab",
            tab: {
              children: manifest.tabs.map((t) => ({
                object: "block",
                type: "paragraph",
                paragraph: {
                  rich_text: [{ type: "text", text: { content: t.label } }],
                  ...(t.markdown
                    ? { children: [{ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: t.markdown } }] } }] }
                    : {}),
                },
              })),
            },
          },
        ]);
        completed.push({ step: "tabs", id: "tab_container", result: { block_id: res[0]?.id } });
      } catch {
        failed.push({ step: "tabs", id: "tab_container", error: "write_outcome_unverified" });
      }
    }

    for (const v of manifest.visuals) {
      if (failed.length) break; // Unknown provider outcome fences all later mutations.
      try {
        const { rendered, source } = renderTrustedVisualUpload(v.component_type, {
          ...v.props,
          component_id: v.component_id,
          version: v.version,
          theme: manifest.theme,
          source_ids: v.source_ids,
          stale_after_seconds: v.stale_after_seconds,
        });
        const caption = formatComponentCaption({
          ...rendered.metadata,
          user_caption: v.caption,
        });
        const up = await uploadFile({
          filename: `${v.component_id}-v${v.version}.html`,
          content_type: "text/html",
          source,
          attach_to: { block_id: manifest.target_page_id, attach_as: "embed", caption },
        });
        if (!up.ok) {
          failed.push({ step: "html_visual", id: v.component_id, error: "write_outcome_unverified" });
        } else {
          const artifact = up.data as { file_upload_id?: string; block_id?: string; block_type?: string };
          completed.push({ step: "html_visual", id: v.component_id, result: {
            file_upload_id: artifact.file_upload_id,
            block_id: artifact.block_id,
            block_type: artifact.block_type,
          } });
        }
      } catch {
        failed.push({ step: "html_visual", id: v.component_id, error: "write_outcome_unverified" });
      }
    }

    for (const nv of manifest.native_views) {
      if (failed.length) break;
      try {
        const body = {
          data_source_id: nv.data_source_id,
          ...(nv.mode === "dashboard_widget" && nv.dashboard_view_id
            ? { view_id: nv.dashboard_view_id }
            : {
                create_database: {
                  parent: { type: "page_id" as const, page_id: manifest.target_page_id },
                  ...(nv.show_data_source_title !== undefined
                    ? { show_data_source_title: nv.show_data_source_title }
                    : {}),
                },
              }),
          name: nv.name,
          type: nv.type,
          ...(nv.filter ? { filter: nv.filter } : {}),
          ...(nv.quick_filters ? { quick_filters: nv.quick_filters } : {}),
          ...(nv.sorts ? { sorts: nv.sorts } : {}),
          ...(nv.configuration ? { configuration: nv.configuration } : {}),
        };
        const createdView = await notion.views.create(asSdk<CreateViewBody>(body));
        completed.push({ step: "native_view", id: nv.id, result: { view_id: createdView.id } });
      } catch {
        failed.push({ step: "native_view", id: nv.id, error: "write_outcome_unverified" });
      }
    }

    // Preserve actual planned execution order; grouping successes ahead of failures
    // would misrepresent which mutation preceded a possibly uncertain failure.
    const order = [
      ...(manifest.banner_callout ? [{ step: "callout", id: "banner" }] : []),
      ...(manifest.tabs?.length ? [{ step: "tabs", id: "tab_container" }] : []),
      ...manifest.visuals.map((v) => ({ step: "html_visual", id: v.component_id })),
      ...manifest.native_views.map((v) => ({ step: "native_view", id: v.id })),
    ];
    const effects = order.map(({ step, id }) => {
      const done = completed.find((item) => item.step === step && item.id === id);
      if (done) return { step, id, status: "completed" as const, result: done.result };
      const problem = failed.find((item) => item.step === step && item.id === id);
      if (problem) return { step, id, status: "indeterminate" as const, reason_code: problem.error };
      return { step, id, status: "not_attempted" as const, reason_code: "blocked_by_prior_uncertain_write" };
    });
    if (failed.length > 0) {
      return {
        ok: false,
        error: {
          code: "dashboard_partial_failure",
          message: `Dashboard ${manifest.dashboard_id} had ${completed.length} confirmed completed and ${failed.length} indeterminate non-atomic steps; remote writes may have committed.`,
          fix: "Read back and reconcile every effect against the target page before any retry. Never repeat the full manifest after a timeout or unknown write outcome.",
          details: {
            dashboard_id: manifest.dashboard_id,
            target_page_id: manifest.target_page_id,
            non_atomic: true,
            reconciliation_required: true,
            completed_count: completed.length,
            failed_count: failed.length, // legacy field; unsuccessful API responses are not proof of non-commit
            indeterminate_count: failed.length,
            not_attempted_count: order.length - completed.length - failed.length,
            effects,
            warnings: check.warnings,
          },
        },
      };
    }
    return {
      ok: true,
      data: {
        dashboard_id: manifest.dashboard_id,
        non_atomic: true,
        reconciliation_required: false,
        completed_count: completed.length,
        failed_count: 0,
        completed,
        failed,
        warnings: check.warnings,
      },
    };
  }),
});

register({
  name: "inspect_dashboard",
  access: "read",
  domain: "visuals",
  description: "Inspect a Notion dashboard page's top-level blocks, interactive HTML embeds, linked DB blocks, and read-only layout constraints.",
  batchable: true,
  schema: z.object({ page_id: notionId() }),
  example: { page_id: "<page-id>" },
  handler: tryHandler(async ({ page_id }) => inspectPageDashboard(page_id)),
});

register({
  name: "export_dashboard_layout",
  access: "read",
  domain: "visuals",
  description: "Export a versioned, hash-verified JSON snapshot of a dashboard page's inspectable layout and HTML components.",
  batchable: false,
  schema: z.object({ page_id: notionId(), snapshot_label: z.string().optional() }),
  example: { page_id: "<page-id>", snapshot_label: "pre-redesign" },
  handler: tryHandler(async ({ page_id, snapshot_label }) => {
    const inspection = await inspectPageDashboard(page_id);
    if (!inspection.ok) return inspection;
    const inspected = inspection.data;
    return {
      ok: true,
      data: {
        snapshot_version: "1.0",
        label: snapshot_label ?? "snapshot",
        exported_at: new Date().toISOString(),
        state: inspected,
        fingerprint: stableStringify(inspected.block_counts),
        non_restorable_notes: READ_ONLY_LIMITATIONS,
      },
    };
  }),
});

register({
  name: "compare_dashboard_layout",
  access: "read",
  domain: "visuals",
  description: "Compare two exported dashboard snapshots (or inspect differences in block counts and HTML component versions).",
  batchable: false,
  schema: z.object({
    baseline: z.record(z.string(), z.unknown()),
    target: z.record(z.string(), z.unknown()),
  }),
  example: { baseline: { total_top_blocks: 3 }, target: { total_top_blocks: 5 } },
  handler: tryHandler(async ({ baseline, target }) => {
    const same = stableStringify(baseline) === stableStringify(target);
    const changedKeys = [...new Set([...Object.keys(baseline), ...Object.keys(target)])].filter(
      (k) => stableStringify(baseline[k]) !== stableStringify(target[k])
    );
    return { ok: true, data: { identical: same, changed_keys: changedKeys } };
  }),
});

register({
  name: "reconcile_dashboard",
  access: "write",
  domain: "visuals",
  description:
    "Detect HTML visual component drift on a dashboard page against a manifest and apply missing/stale HTML updates safely without duplicating existing components.",
  batchable: false,
  schema: z.object({ manifest: DASHBOARD_MANIFEST_SCHEMA, dry_run: z.boolean().optional() }),
  example: {
    manifest: { dashboard_id: "sample", title: "Sample", target_page_id: "<page-id>", visuals: [], native_views: [] },
    dry_run: true,
  },
  handler: tryHandler(async ({ manifest, dry_run }): Promise<OperationResult<unknown>> => {
    // A reconcile write must not bypass the same manifest validation used by
    // plan/apply. Invalid or duplicate component identities are never writes.
    const check = validateManifestLogic(manifest);
    if (!check.valid) return { ok: false, error: {
      code: "manifest_validation_failed",
      message: check.errors.join("; "),
      fix: "Correct the manifest before dashboard reconciliation.",
    } };
    if (!dry_run && manifest.visuals.length) {
      const denied = ["upload_file", "append_blocks", "update_block"].find((op) => !isOperationAllowed(op));
      if (denied) return { ok: false, error: {
        code: "operation_not_allowed",
        message: "Dashboard reconciliation requires a disabled primitive operation.",
        fix: `Enable ${denied} explicitly or use dry_run.`,
      } };
    }
    const inspection = await inspectPageDashboard(manifest.target_page_id);
    if (!inspection.ok) return inspection;
    const live = inspection.data;
    const existingById = new Map(
      live.html_components
        .filter((c) => typeof c.component_id === "string")
        .map((c) => [c.component_id as string, c])
    );
    const actions: Array<{ component_id: string; action: string; block_id?: string; file_upload_id?: string; reason_code?: string }> = [];
    let uncertain = false;
    for (const v of manifest.visuals) {
      if (uncertain) {
        actions.push({ component_id: v.component_id, action: "not_attempted", reason_code: "blocked_by_prior_uncertain_write" });
        continue;
      }
      const { rendered, source } = renderTrustedVisualUpload(v.component_type, {
        ...v.props,
        component_id: v.component_id,
        version: v.version,
        theme: manifest.theme,
        source_ids: v.source_ids,
        stale_after_seconds: v.stale_after_seconds,
      });
      if (!rendered.valid) return { ok: false, error: {
        code: "rendered_html_invalid",
        message: "Dashboard reconciliation refused an invalid visual component.",
        fix: "Validate the component props before another attempt.",
      } };
      const existing = existingById.get(v.component_id);
      if (existing && existing.content_sha256_prefix === rendered.metadata.content_sha256?.slice(0, 12) && existing.version === v.version && !existing.is_stale) {
        actions.push({ component_id: v.component_id, action: "unchanged", block_id: String(existing.block_id) });
        continue;
      }
      if (dry_run) {
        actions.push({
          component_id: v.component_id,
          action: existing ? "would_update" : "would_create",
          ...(existing ? { block_id: String(existing.block_id) } : {}),
        });
        continue;
      }
      const caption = formatComponentCaption({
        ...rendered.metadata,
        previous_version: existing?.version as string | undefined,
        user_caption: v.caption,
      });
      const uploaded = await uploadFile({
        filename: `${v.component_id}-v${v.version}.html`,
        content_type: "text/html",
        source,
        ...(existing ? {} : { attach_to: { block_id: manifest.target_page_id, attach_as: "embed" as const, caption } }),
      });
      if (!uploaded.ok) {
        uncertain = true; // Even a rejected promise can conceal a remote file commit.
        actions.push({ component_id: v.component_id, action: "indeterminate",
          ...(existing ? { block_id: String(existing.block_id) } : {}),
          reason_code: "upload_outcome_unverified" });
        continue;
      }
      const artifact = uploaded.data as { file_upload_id: string; block_id?: string };
      if (existing) {
        try {
          const notion = await getClient();
          const blockId = String(existing.block_id);
          // START is fsynced before the remote block mutation; an uncertain
          // response leaves the phase unresolved for native reconciliation.
          const updatePhase = await beginProtectedMutationPhase("dashboard.embed_update", {
            block_id: blockId, file_upload_id: artifact.file_upload_id,
          });
          const response = await notion.blocks.update({
            block_id: blockId,
            embed: {
              type: "file_upload",
              file_upload: { id: artifact.file_upload_id },
              caption: [{ type: "text", text: { content: caption } }],
            },
          } as any);
          const saved = response as { id?: unknown; type?: unknown } | null;
          if (!saved || saved.type !== "embed" || typeof saved.id !== "string" ||
              saved.id.replace(/-/g, "").toLowerCase() !== blockId.replace(/-/g, "").toLowerCase()) {
            throw new Error("Dashboard embed update response identity unverified");
          }
          await settleProtectedMutationPhase(updatePhase, {
            block_id: blockId, file_upload_id: artifact.file_upload_id,
          });
          actions.push({ component_id: v.component_id, action: "updated", block_id: blockId, file_upload_id: artifact.file_upload_id });
        } catch {
          // Timeout-after-send is not proof of failure. Fence every following write.
          uncertain = true;
          actions.push({ component_id: v.component_id, action: "indeterminate",
            block_id: String(existing.block_id), file_upload_id: artifact.file_upload_id,
            reason_code: "block_update_outcome_unverified" });
        }
      } else {
        actions.push({
          component_id: v.component_id,
          action: "created",
          block_id: (uploaded.data as { block_id?: string }).block_id,
        });
      }
    }
    if (uncertain) {
      return { ok: false, error: {
        code: "dashboard_reconciliation_indeterminate",
        message: "Dashboard reconciliation stopped after an uncertain Notion write; prior effects may have committed.",
        fix: "Read back the exact components and uploaded file identities before any continuation. Never replay the full manifest.",
        send_state: "sent_outcome_unknown",
        details: {
          dashboard_id: manifest.dashboard_id, reconciliation_required: true, non_atomic: true,
          effects: actions.map((a) => ({
            step: "html_visual", id: a.component_id,
            status: a.action === "indeterminate" ? "indeterminate" :
              a.action === "not_attempted" ? "not_attempted" : "completed",
            ...(a.block_id ? { block_id: a.block_id } : {}),
            ...(a.file_upload_id ? { file_upload_id: a.file_upload_id } : {}),
            ...(a.reason_code ? { reason_code: a.reason_code } : {}),
          })),
        },
      } };
    }
    return {
      ok: true,
      data: {
        dashboard_id: manifest.dashboard_id,
        dry_run: dry_run ?? false,
        non_atomic: true,
        actions,
        notes: READ_ONLY_LIMITATIONS,
      },
    };
  }),
});
