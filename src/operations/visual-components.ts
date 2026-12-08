import { z } from "zod";
import { register } from "./registry.js";
import type { OperationResult } from "./types.js";
import { tryHandler } from "../utils/handler.js";
import { notionId } from "../schema/id.js";
import { uploadFile } from "./files.js";
import { formatComponentCaption } from "./html-blocks.js";
import {
  getVisualComponent,
  listVisualComponents,
  renderVisualComponent,
  VISUAL_COMPONENT_IDS,
} from "../visuals/component-registry.js";

register({
  name: "list_visual_components",
  access: "read",
  domain: "visuals",
  description: "List all reusable, self-contained HTML/SVG visual components in the NotionNow visual framework.",
  batchable: false,
  schema: z.object({
    category: z
      .enum(["metrics", "navigation", "relations", "chronology", "analytics", "audio_transcript", "status"])
      .optional(),
  }),
  example: { category: "chronology" },
  handler: tryHandler(async ({ category }) => {
    const items = listVisualComponents(category);
    return { ok: true, data: { count: items.length, components: items } };
  }),
});

register({
  name: "get_visual_component",
  access: "read",
  domain: "visuals",
  description: "Retrieve metadata and example input contract for a registered visual component.",
  batchable: true,
  schema: z.object({
    component_type: z.string().min(1),
  }),
  example: { component_type: "multi_track_chronology" },
  handler: tryHandler(async ({ component_type }) => {
    const def = getVisualComponent(component_type);
    if (!def) {
      return {
        ok: false,
        error: {
          code: "unknown_visual_component",
          message: `Unknown visual component "${component_type}". Available: ${VISUAL_COMPONENT_IDS.join(", ")}`,
          fix: "Call list_visual_components to inspect valid component_type IDs.",
        },
      };
    }
    return { ok: true, data: def };
  }),
});

register({
  name: "render_visual_component",
  access: "write",
  domain: "visuals",
  description:
    "Render a self-contained visual component into validated HTML5/SVG and optionally upload + attach it as an interactive embed block inside a Notion page.",
  batchable: false,
  schema: z.object({
    component_type: z.enum(VISUAL_COMPONENT_IDS as [string, ...string[]]),
    props: z.record(z.string(), z.unknown()).describe("Component input payload matching component_type."),
    attach_to_page_id: notionId("block").optional().describe("Optional parent page_id or block_id to immediately upload & embed."),
    caption: z.string().optional(),
  }),
  example: {
    component_type: "kpi_card",
    props: { title: "Case Metrics", cards: [{ label: "Verified", value: 14, status: "ok" }] },
  },
  handler: tryHandler(async ({ component_type, props, attach_to_page_id, caption }): Promise<OperationResult<unknown>> => {
    const rendered = renderVisualComponent(component_type, props);
    if (!rendered.valid) {
      return {
        ok: false,
        error: {
          code: "rendered_html_invalid",
          message: rendered.warnings.join("; "),
          fix: "Check component props for invalid token strings or oversized data payloads.",
        },
      };
    }
    if (!attach_to_page_id) {
      return { ok: true, data: rendered };
    }
    const captionText = formatComponentCaption({
      ...rendered.metadata,
      user_caption: caption,
    });
    const uploaded = await uploadFile({
      filename: `${rendered.metadata.component_id}-v${rendered.metadata.version}.html`,
      content_type: "text/html",
      source: { type: "base64", data: Buffer.from(rendered.html, "utf8").toString("base64") },
      attach_to: {
        block_id: attach_to_page_id,
        attach_as: "embed",
        caption: captionText,
      },
    });
    if (!uploaded.ok) return uploaded;
    return {
      ok: true,
      data: {
        component_type,
        metadata: rendered.metadata,
        byte_size: rendered.byte_size,
        upload: uploaded.data,
      },
    };
  }),
});
