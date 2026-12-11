import { z } from "zod";
import { register } from "./registry.js";
import { isOperationAllowed } from "./access.js";
import type { OperationResult } from "./types.js";
import { getClient } from "../services/notion.js";
import { tryHandler } from "../utils/handler.js";
import { asSdk, type AppendBlockBody, type AppendBlockChildren, type UpdateBlockBody } from "../utils/notion-types.js";
import { notionId } from "../schema/id.js";
import { uploadFile } from "./files.js";
import {
  bundleHtmlComponent,
  extractHtmlMetadata,
  validateHtmlBundle,
} from "../visuals/html-bundler.js";

const NN_CAPTION_PREFIX = "[nn:";

// Untrusted caller-authored HTML/CSS/JS is not executable workspace content.
// Keep validation and dry-run inspection; use the registered server renderer
// for actual HTML publication until a separate sandbox/ledger is attested.
function rawHtmlPublicationEnabled(): boolean {
  // No environment switch or caller-provided attestation can grant this.
  return false;
}
function rawHtmlPublicationRefused(): OperationResult<never> {
  return { ok: false, error: {
    code: "untrusted_html_publication_refused",
    message: "Caller-authored HTML cannot be published as executable Notion content.",
    fix: "Use validate_html_block for inspection or render_visual_component with a registered server-owned renderer.",
  } };
}

export function formatComponentCaption(meta: {
  component_id: string;
  version: string;
  sha256: string;
  content_sha256?: string;
  generated_at: string;
  stale_after_seconds?: number;
  previous_version?: string;
  user_caption?: string;
}): string {
  const parts = [
    `id=${meta.component_id}`,
    `v=${meta.version}`,
    `sha=${meta.sha256.slice(0, 12)}`,
    ...(meta.content_sha256 ? [`content=${meta.content_sha256.slice(0, 12)}`] : []),
    `gen=${meta.generated_at}`,
  ];
  if (typeof meta.stale_after_seconds === "number") parts.push(`stale=${meta.stale_after_seconds}`);
  if (meta.previous_version) parts.push(`prev=${meta.previous_version}`);
  const tag = `${NN_CAPTION_PREFIX}${parts.join(";")}]`;
  return meta.user_caption ? `${meta.user_caption} ${tag}` : tag;
}

export function parseComponentCaption(captionText: string | undefined): {
  component_id?: string;
  version?: string;
  sha256_prefix?: string;
  content_sha256_prefix?: string;
  generated_at?: string;
  stale_after_seconds?: number;
  previous_version?: string;
  is_stale?: boolean;
} | undefined {
  if (!captionText) return undefined;
  const match = captionText.match(/\[nn:([^\]]+)\]/);
  if (!match) return undefined;
  const kv = new Map<string, string>();
  for (const part of match[1].split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0) kv.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const generated_at = kv.get("gen");
  const staleRaw = kv.get("stale");
  const staleSec = staleRaw !== undefined && Number.isFinite(Number(staleRaw)) ? Number(staleRaw) : undefined;
  let is_stale: boolean | undefined;
  if (generated_at && staleSec !== undefined) {
    const ts = Date.parse(generated_at);
    if (!Number.isNaN(ts)) is_stale = Date.now() - ts > staleSec * 1000;
  }
  return {
    component_id: kv.get("id"),
    version: kv.get("v"),
    sha256_prefix: kv.get("sha"),
    content_sha256_prefix: kv.get("content"),
    generated_at,
    stale_after_seconds: staleSec,
    previous_version: kv.get("prev"),
    is_stale,
  };
}

function richTextPlain(items: unknown): string {
  if (!Array.isArray(items)) return "";
  return items.map((x) => (x as { plain_text?: string; text?: { content?: string } })?.plain_text ?? (x as { text?: { content?: string } })?.text?.content ?? "").join("");
}

function summarizeEmbedBlock(block: Record<string, unknown>) {
  const embed = (block.embed ?? {}) as { url?: string; caption?: unknown };
  const caption = richTextPlain(embed.caption);
  const parsed = parseComponentCaption(caption);
  return {
    block_id: block.id,
    type: block.type,
    url: embed.url,
    caption,
    component: parsed,
    last_edited_time: block.last_edited_time,
    in_trash: block.in_trash ?? false,
  };
}

const HtmlBundleParams = z.object({
  component_id: z.string().min(1).describe("Stable logical identifier for idempotent reconciliation."),
  version: z.string().min(1).optional().describe("Semantic component version (default '1.0.0')."),
  title: z.string().optional(),
  html: z.string().min(1).describe("HTML markup fragment or full HTML5 document."),
  css: z.string().optional().describe("Inline CSS appended cleanly inside bundled <style>."),
  js: z.string().optional().describe("Inline vanilla JS appended cleanly inside bundled <script>."),
  data: z.unknown().optional().describe("JSON data embedded inside <script id='nn-data' type='application/json'>."),
  stale_after_seconds: z.number().int().min(1).optional(),
  source_ids: z.array(z.string()).optional().describe("Canonical Notion page/data_source IDs represented by this widget."),
  theme: z.enum(["auto", "light", "dark"]).optional(),
  caption: z.string().optional(),
});

register({
  name: "validate_html_block",
  access: "read",
  domain: "visuals",
  description:
    "Statically check a self-contained HTML component for known resource, navigation, token and size risks without uploading. This does not certify script safety or prevent all exfiltration.",
  batchable: true,
  schema: HtmlBundleParams.omit({ caption: true }),
  example: { component_id: "kpi-summary", html: "<div>Hello</div>", version: "1.0.0" },
  handler: tryHandler(async (params): Promise<OperationResult<unknown>> => {
    const { html, metadata, validation } = bundleHtmlComponent(params);
    return {
      ok: true,
      data: {
        valid: validation.valid,
        issues: validation.issues,
        metadata,
        preview_length: html.length,
        extracted_metadata: extractHtmlMetadata(html),
      },
    };
  }),
});

register({
  name: "create_html_block",
  access: "write",
  domain: "visuals",
  description:
    "Bundle, validate, upload (text/html via file_uploads), and attach an interactive HTML embed block to a Notion page/block with readback verification.",
  batchable: false,
  schema: HtmlBundleParams.extend({
    parent_id: notionId("block").describe("Target page_id or block_id where the interactive HTML embed will be placed."),
    position: z.enum(["start", "end"]).optional(),
    after: notionId("block").optional(),
    filename: z.string().optional().describe("Override uploaded filename (must end with .html or .htm)."),
  }).refine((v) => !(v.position && v.after), { message: "Pass at most one of position or after." }),
  example: {
    parent_id: "<page-id>",
    component_id: "kpi-overview",
    html: "<div><h2>KPIs</h2></div>",
  },
  handler: tryHandler(async (params): Promise<OperationResult<unknown>> => {
    if (!rawHtmlPublicationEnabled()) return rawHtmlPublicationRefused();
    const { html, metadata, validation } = bundleHtmlComponent(params);
    if (!validation.valid) {
      return {
        ok: false,
        error: {
          code: "html_validation_failed",
          message: validation.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; "),
          fix: "Remove prohibited external scripts/network/eval calls or secrets and retry validate_html_block.",
        },
      };
    }
    const captionText = formatComponentCaption({
      ...metadata,
      user_caption: params.caption,
    });
    const filename = params.filename && /\.html?$/i.test(params.filename)
      ? params.filename
      : `${params.component_id.replace(/[^a-zA-Z0-9_-]/g, "_")}-v${metadata.version}.html`;
    const uploadRes = await uploadFile({
      filename,
      content_type: "text/html",
      source: { type: "base64", data: Buffer.from(html, "utf8").toString("base64") },
      attach_to: {
        block_id: params.parent_id,
        caption: captionText,
        attach_as: "embed",
        ...(params.position ? { position: params.position } : {}),
        ...(params.after ? { after: params.after } : {}),
      },
    });
    if (!uploadRes.ok) return uploadRes;
    const uploaded = uploadRes.data as { file_upload_id: string; block_id?: string; block_type?: string };
    let verified = false;
    let embedUrl: string | undefined;
    if (uploaded.block_id) {
      try {
        const notion = await getClient();
        const rb = (await notion.blocks.retrieve({ block_id: uploaded.block_id })) as Record<string, unknown>;
        verified = rb.type === "embed";
        embedUrl = ((rb.embed as { url?: string } | undefined) ?? {}).url;
      } catch {
        verified = false;
      }
    }
    return {
      ok: true,
      data: {
        action: "created",
        file_upload_id: uploaded.file_upload_id,
        block_id: uploaded.block_id,
        block_type: uploaded.block_type ?? "embed",
        verified,
        embed_url: embedUrl,
        metadata,
        warnings: validation.issues.filter((i) => i.severity === "warning").map((i) => i.message),
      },
    };
  }),
});

register({
  name: "get_html_block",
  access: "read",
  domain: "visuals",
  description: "Retrieve an interactive HTML embed block and parse component ID, version, SHA prefix, and staleness state.",
  batchable: true,
  schema: z.object({
    block_id: notionId("block"),
  }),
  example: { block_id: "<embed-block-id>" },
  handler: tryHandler(async ({ block_id }) => {
    const notion = await getClient();
    const block = (await notion.blocks.retrieve({ block_id })) as Record<string, unknown>;
    if (block.type !== "embed") {
      return {
        ok: false,
        error: {
          code: "not_embed_block",
          message: `Block ${block_id} has type "${String(block.type)}", expected "embed".`,
          fix: "Pass the block_id of an embed block created by create_html_block.",
        },
      };
    }
    return { ok: true, data: summarizeEmbedBlock(block) };
  }),
});

register({
  name: "list_html_blocks",
  access: "read",
  domain: "visuals",
  description: "List interactive HTML embed blocks directly under a page or container block, optionally recursing one level into tabs/columns.",
  batchable: true,
  schema: z.object({
    parent_id: notionId("block"),
    include_nested: z.boolean().optional().describe("Inspect one extra container level (tabs/columns/toggles) for HTML embeds."),
  }),
  example: { parent_id: "<page-id>", include_nested: true },
  handler: tryHandler(async ({ parent_id, include_nested }) => {
    const notion = await getClient();
    const collected: ReturnType<typeof summarizeEmbedBlock>[] = [];
    const scanChildren = async (containerId: string, depth: number) => {
      let cursor: string | undefined;
      do {
        const res = await notion.blocks.children.list({
          block_id: containerId,
          page_size: 100,
          ...(cursor ? { start_cursor: cursor } : {}),
        });
        for (const blk of res.results as Array<Record<string, unknown>>) {
          if (blk.type === "embed") {
            const summary = summarizeEmbedBlock(blk);
            if (summary.component || summary.url) collected.push(summary);
          } else if (include_nested && depth < 2 && blk.has_children === true && typeof blk.id === "string") {
            await scanChildren(blk.id, depth + 1);
          }
        }
        cursor = res.has_more && res.next_cursor ? res.next_cursor : undefined;
      } while (cursor);
    };
    await scanChildren(parent_id, 0);
    return { ok: true, data: { parent_id, count: collected.length, blocks: collected } };
  }),
});

register({
  name: "update_html_block",
  access: "write",
  domain: "visuals",
  description:
    "Update an existing interactive HTML embed block by uploading a new HTML version and replacing the block in place (or preserving a versioned snapshot).",
  batchable: false,
  schema: HtmlBundleParams.extend({
    block_id: notionId("block"),
    preserve_previous: z
      .boolean()
      .optional()
      .describe("If true, appends a new versioned block on parent_id and records previous_block_id instead of overwriting in place."),
    parent_id: notionId("block").optional().describe("Required when preserve_previous is true."),
  }).refine((v) => !v.preserve_previous || Boolean(v.parent_id), {
    message: "parent_id is required when preserve_previous is true.",
  }),
  example: {
    block_id: "<embed-block-id>",
    component_id: "kpi-overview",
    version: "1.1.0",
    html: "<div>Updated KPIs</div>",
  },
  handler: tryHandler(async (params): Promise<OperationResult<unknown>> => {
    if (!rawHtmlPublicationEnabled()) return rawHtmlPublicationRefused();
    const notion = await getClient();
    const existing = (await notion.blocks.retrieve({ block_id: params.block_id })) as Record<string, unknown>;
    if (existing.type !== "embed") {
      return {
        ok: false,
        error: {
          code: "not_embed_block",
          message: `Block ${params.block_id} has type "${String(existing.type)}", expected "embed".`,
          fix: "Target an existing embed block.",
        },
      };
    }
    const prevSummary = summarizeEmbedBlock(existing);
    const previous_version = prevSummary.component?.version;
    const { html, metadata, validation } = bundleHtmlComponent({
      ...params,
      previous_version,
    });
    if (!validation.valid) {
      return {
        ok: false,
        error: {
          code: "html_validation_failed",
          message: validation.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; "),
          fix: "Resolve validation errors before updating.",
        },
      };
    }
    const captionText = formatComponentCaption({
      ...metadata,
      previous_version,
      user_caption: params.caption,
    });
    const blockPrimitive = params.preserve_previous ? "append_blocks" : "update_block";
    if (!isOperationAllowed(blockPrimitive)) return { ok: false, error: {
      code: "operation_not_allowed",
      message: "HTML block replacement requires an unavailable primitive permission.",
      fix: `Enable ${blockPrimitive} before publishing this update.`,
    } };
    const uploadRes = await uploadFile({
      filename: `${params.component_id.replace(/[^a-zA-Z0-9_-]/g, "_")}-v${metadata.version}.html`,
      content_type: "text/html",
      source: { type: "base64", data: Buffer.from(html, "utf8").toString("base64") },
    });
    if (!uploadRes.ok) return uploadRes;
    const fileUploadId = (uploadRes.data as { file_upload_id: string }).file_upload_id;

    if (params.preserve_previous && params.parent_id) {
      try {
        const appended = await notion.blocks.children.append(
          asSdk<AppendBlockBody>({
            block_id: params.parent_id,
            position: { type: "after_block", after_block: { id: params.block_id } },
            children: asSdk<AppendBlockChildren>([
              {
                object: "block",
                type: "embed",
                embed: {
                  type: "file_upload",
                  file_upload: { id: fileUploadId },
                  caption: [{ type: "text", text: { content: captionText } }],
                },
              },
            ]),
          })
        );
        return {
          ok: true,
          data: {
            action: "versioned_append",
            block_id: appended.results[0]?.id,
            previous_block_id: params.block_id,
            previous_version,
            file_upload_id: fileUploadId,
            metadata,
            verified: false,
            verification_required: true,
          },
        };
      } catch {
        // The provider may have appended before its acknowledgment was lost.
        // Never disclose the exception or automatically append a second time.
        return { ok: false, error: {
          code: "html_block_append_outcome_unknown",
          message: "The HTML upload completed, but the versioned append outcome is unknown.",
          fix: "Read back the parent blocks and uploaded file before another mutation; do not retry blindly.",
          send_state: "sent_outcome_unknown",
          details: { block_id: params.block_id, parent_id: params.parent_id,
            file_upload_id: fileUploadId, reconciliation_required: true },
        } };
      }
    }

    try {
      const updated = (await notion.blocks.update(
        asSdk<UpdateBlockBody>({
          block_id: params.block_id,
          embed: {
            type: "file_upload",
            file_upload: { id: fileUploadId },
            caption: [{ type: "text", text: { content: captionText } }],
          },
        })
      )) as Record<string, unknown>;
      return {
        ok: true,
        data: {
          action: "updated",
          block_id: updated.id ?? params.block_id,
          previous_version,
          file_upload_id: fileUploadId,
          // An immediate API response is not an independent native readback.
          verified: false,
          verification_required: true,
          metadata,
        },
      };
    } catch {
      // An update exception can arrive after the provider committed. Never
      // expose the raw exception (URLs, auth headers, account details) or
      // advise blind reuse/reupload of the already-created file.
      return {
        ok: false,
        error: {
          code: "html_block_update_outcome_unknown",
          message: "The HTML upload completed, but the embed update outcome is unknown.",
          fix: "Reconcile the exact block and file upload through native Notion readback before any further mutation.",
          send_state: "sent_outcome_unknown",
          details: { block_id: params.block_id, file_upload_id: fileUploadId, reconciliation_required: true },
        },
      };
    }
  }),
});

register({
  name: "ensure_html_block",
  access: "write",
  domain: "visuals",
  description:
    "Idempotently create or update an interactive HTML embed block identified by `component_id` inside `parent_id`, avoiding duplicates when content SHA-256 and version already match.",
  batchable: false,
  schema: HtmlBundleParams.extend({
    parent_id: notionId("block"),
    dry_run: z.boolean().optional(),
  }),
  example: {
    parent_id: "<page-id>",
    component_id: "paternity-kpi",
    version: "1.0.0",
    html: "<div>KPI</div>",
    dry_run: true,
  },
  handler: tryHandler(async (params): Promise<OperationResult<unknown>> => {
    if (!params.dry_run && !rawHtmlPublicationEnabled()) return rawHtmlPublicationRefused();
    const notion = await getClient();
    const { html, metadata, validation } = bundleHtmlComponent(params);
    if (!validation.valid) {
      return {
        ok: false,
        error: {
          code: "html_validation_failed",
          message: validation.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; "),
          fix: "Fix validation errors before ensuring HTML block.",
        },
      };
    }
    const allChildren: Array<Record<string, unknown>> = [];
    const visitedCursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      if (++pages > 1000) {
        return { ok: false, error: { code: "incomplete_html_component_scan",
          message: "HTML component inventory exceeded the bounded scan limit.",
          fix: "Reconcile the complete parent block listing before any HTML write." } };
      }
      const page = await notion.blocks.children.list({
        block_id: params.parent_id, page_size: 100,
        ...(cursor ? { start_cursor: cursor } : {}),
      });
      allChildren.push(...(page.results as Array<Record<string, unknown>>));
      if (page.has_more) {
        const next = page.next_cursor;
        if (typeof next !== "string" || !next.trim() || visitedCursors.has(next)) {
          return { ok: false, error: { code: "incomplete_html_component_scan",
            message: "Provider pagination returned an absent, blank, or repeated cursor.",
            fix: "Reconcile the complete parent block listing before any HTML write." } };
        }
        visitedCursors.add(next);
        cursor = next;
      } else cursor = undefined;
    } while (cursor);
    const existingMatches = allChildren
      .filter((b) => b.type === "embed")
      .map(summarizeEmbedBlock)
      .filter((s) => s.component?.component_id === params.component_id);

    if (existingMatches.length > 1) {
      return {
        ok: false,
        error: {
          code: "duplicate_html_component",
          message: `Found ${existingMatches.length} embed blocks for component_id="${params.component_id}".`,
          fix: "Archive or remove duplicate blocks before reconciling.",
        },
      };
    }
    const existing = existingMatches[0];
    if (existing) {
      const sameVersion = existing.component?.version === metadata.version;
      const sameSha = (existing.component?.content_sha256_prefix !== undefined &&
        existing.component.content_sha256_prefix === metadata.content_sha256?.slice(0, 12)) ||
        existing.component?.sha256_prefix === metadata.sha256.slice(0, 12);
      if (sameVersion && sameSha && !existing.component?.is_stale) {
        return {
          ok: true,
          data: { action: "existing", block_id: existing.block_id, metadata, verified: true },
        };
      }
      if (params.dry_run) {
        return {
          ok: true,
          data: {
            action: "would_update",
            block_id: existing.block_id,
            existing_version: existing.component?.version,
            next_version: metadata.version,
          },
        };
      }
      if (!isOperationAllowed("update_block")) return { ok: false, error: {
        code: "operation_not_allowed",
        message: "HTML block reconciliation requires update_block permission.",
        fix: "Enable update_block or use dry_run.",
      } };
      const uploadRes = await uploadFile({
        filename: `${params.component_id}-v${metadata.version}.html`,
        content_type: "text/html",
        source: { type: "base64", data: Buffer.from(html, "utf8").toString("base64") },
      });
      if (!uploadRes.ok) return uploadRes;
      const fileUploadId = (uploadRes.data as { file_upload_id: string }).file_upload_id;
      const captionText = formatComponentCaption({
        ...metadata,
        previous_version: existing.component?.version,
        user_caption: params.caption,
      });
      try {
        await notion.blocks.update(
          asSdk<UpdateBlockBody>({
            block_id: String(existing.block_id),
            embed: {
              type: "file_upload",
              file_upload: { id: fileUploadId },
              caption: [{ type: "text", text: { content: captionText } }],
            },
          })
        );
      } catch {
        return { ok: false, error: {
          code: "html_block_update_outcome_unknown",
          message: "The HTML upload completed, but the component replacement outcome is unknown.",
          fix: "Reconcile the target block and uploaded file before any further mutation.",
          send_state: "sent_outcome_unknown",
          details: { block_id: existing.block_id, file_upload_id: fileUploadId, reconciliation_required: true },
        } };
      }
      return {
        ok: true,
        data: {
          action: "updated",
          block_id: existing.block_id,
          previous_version: existing.component?.version,
          file_upload_id: fileUploadId,
          metadata,
          verified: false,
          verification_required: true,
        },
      };
    }

    if (params.dry_run) {
      return { ok: true, data: { action: "would_create", component_id: params.component_id, metadata } };
    }
    const captionText = formatComponentCaption({ ...metadata, user_caption: params.caption });
    const created = await uploadFile({
      filename: `${params.component_id}-v${metadata.version}.html`,
      content_type: "text/html",
      source: { type: "base64", data: Buffer.from(html, "utf8").toString("base64") },
      attach_to: { block_id: params.parent_id, attach_as: "embed", caption: captionText },
    });
    if (!created.ok) return created;
    const d = created.data as { file_upload_id: string; block_id?: string };
    return {
      ok: true,
      data: {
        action: "created",
        block_id: d.block_id,
        file_upload_id: d.file_upload_id,
        metadata,
        // An attachment ID is not native confirmation of saved metadata.
        verified: false,
        verification_required: true,
      },
    };
  }),
});

register({
  name: "refresh_html_block",
  access: "write",
  domain: "visuals",
  description:
    "Refresh an interactive HTML embed block with newly computed HTML/data and a fresh UTC snapshot timestamp while tracking previous version lineage.",
  batchable: false,
  schema: HtmlBundleParams.extend({
    block_id: notionId("block"),
  }),
  example: {
    block_id: "<embed-block-id>",
    component_id: "kpi-overview",
    version: "1.0.1",
    html: "<div>Refreshed</div>",
  },
  handler: tryHandler(async (params): Promise<OperationResult<unknown>> => {
    if (!rawHtmlPublicationEnabled()) return rawHtmlPublicationRefused();
    const notion = await getClient();
    const existing = (await notion.blocks.retrieve({ block_id: params.block_id })) as Record<string, unknown>;
    const prev = summarizeEmbedBlock(existing).component?.version;
    const { html, metadata, validation } = bundleHtmlComponent({
      ...params,
      previous_version: prev,
    });
    if (!validation.valid) {
      return {
        ok: false,
        error: {
          code: "html_validation_failed",
          message: validation.issues.filter((i) => i.severity === "error").map((i) => i.message).join("; "),
          fix: "Fix validation errors before refreshing.",
        },
      };
    }
    if (!isOperationAllowed("update_block")) return { ok: false, error: {
      code: "operation_not_allowed",
      message: "HTML refresh requires update_block permission.",
      fix: "Enable update_block before refreshing this block.",
    } };
    const uploadRes = await uploadFile({
      filename: `${params.component_id}-v${metadata.version}.html`,
      content_type: "text/html",
      source: { type: "base64", data: Buffer.from(html, "utf8").toString("base64") },
    });
    if (!uploadRes.ok) return uploadRes;
    const fileUploadId = (uploadRes.data as { file_upload_id: string }).file_upload_id;
    const captionText = formatComponentCaption({
      ...metadata,
      previous_version: prev,
      user_caption: params.caption,
    });
    try {
      await notion.blocks.update(
        asSdk<UpdateBlockBody>({
          block_id: params.block_id,
          embed: {
            type: "file_upload",
            file_upload: { id: fileUploadId },
            caption: [{ type: "text", text: { content: captionText } }],
          },
        })
      );
    } catch {
      return { ok: false, error: {
        code: "html_block_update_outcome_unknown",
        message: "The HTML refresh upload completed, but the block update outcome is unknown.",
        fix: "Reconcile the target block and uploaded file before attempting another refresh.",
        send_state: "sent_outcome_unknown",
        details: { block_id: params.block_id, file_upload_id: fileUploadId, reconciliation_required: true },
      } };
    }
    return {
      ok: true,
      data: {
        action: "refreshed",
        block_id: params.block_id,
        previous_version: prev,
        file_upload_id: fileUploadId,
        metadata,
        verified: false,
        verification_required: true,
      },
    };
  }),
});
