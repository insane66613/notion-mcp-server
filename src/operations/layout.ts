import { z } from "zod";
import { register } from "./registry.js";
import { getClient } from "../services/notion.js";
import { tryHandler } from "../utils/handler.js";
import { slimBlock } from "../utils/slim.js";
import { appendBlockTree } from "../utils/write-blocks.js";
import { parseMarkdownToBlocks } from "../markdown/parse.js";
import { asSdk, type UpdateBlockBody } from "../utils/notion-types.js";
import { notionId } from "../schema/id.js";
import { COLOR_SCHEMA } from "../schema/color.js";
import { CALLOUT_ICON_SCHEMA, ICON_SCHEMA } from "../schema/icon.js";
import { BLOCK_INPUT_SCHEMA } from "../schema/blocks.js";

const VERBOSE = z.boolean().optional();

function toChildren(children?: unknown[], markdown?: string): Record<string, unknown>[] {
  if (children?.length) return children as Record<string, unknown>[];
  if (markdown) return parseMarkdownToBlocks(markdown) as unknown as Record<string, unknown>[];
  return [];
}

function richText(text: string) {
  return [{ type: "text" as const, text: { content: text } }];
}

register({
  name: "create_tab_container",
  access: "write",
  domain: "blocks",
  description:
    "Create a native Notion `tab` block with named tab panels, optional per-tab icons/colors, and nested content (markdown or structured blocks).",
  batchable: false,
  schema: z.object({
    parent_id: notionId("block"),
    tabs: z
      .array(
        z.object({
          label: z.string().min(1),
          icon: ICON_SCHEMA.optional(),
          color: COLOR_SCHEMA.optional(),
          markdown: z.string().optional(),
          children: z.array(BLOCK_INPUT_SCHEMA).optional(),
        })
      )
      .min(1)
      .max(20),
    position: z.enum(["start", "end"]).optional(),
    after: notionId("block").optional(),
    verbose: VERBOSE,
  }).refine((input) => input.position === undefined || input.after === undefined, {
    path: ["after"],
    message: "position and after cannot be supplied together.",
  }),
  example: {
    parent_id: "<page-id>",
    tabs: [
      { label: "Overview", icon: { type: "emoji", emoji: "📋" }, markdown: "## Summary" },
      { label: "Timeline", icon: { type: "icon", icon: { name: "calendar", color: "blue" } }, markdown: "No delays." },
    ],
  },
  handler: tryHandler(async ({ parent_id, tabs, position, after, verbose }) => {
    const notion = await getClient();
    const tabBlock: Record<string, unknown> = {
      object: "block",
      type: "tab",
      tab: {
        children: tabs.map((t) => {
          const panelChildren = toChildren(t.children, t.markdown);
          return {
            object: "block",
            type: "paragraph",
            paragraph: {
              rich_text: richText(t.label),
              ...(t.icon ? { icon: t.icon } : {}),
              ...(t.color ? { color: t.color } : {}),
              ...(panelChildren.length ? { children: panelChildren } : {}),
            },
          };
        }),
      },
    };
    const pos = position
      ? { type: position }
      : after
        ? { type: "after_block" as const, after_block: { id: after } }
        : undefined;
    const written = await appendBlockTree(notion, parent_id, [tabBlock], pos);
    return {
      ok: true,
      data: {
        tab_block: written[0] ? slimBlock(written[0], verbose ?? false) : undefined,
        tab_count: tabs.length,
      },
    };
  }),
});

register({
  name: "update_tab",
  access: "write",
  domain: "blocks",
  description:
    "Update an individual tab item's paragraph label, icon, or color, and optionally append nested blocks inside that tab.",
  batchable: false,
  schema: z.object({
    tab_item_block_id: notionId("block").describe("Block ID of the paragraph child representing the tab item."),
    label: z.string().min(1).optional(),
    icon: ICON_SCHEMA.nullable().optional(),
    color: COLOR_SCHEMA.optional(),
    append_markdown: z.string().optional(),
    append_children: z.array(BLOCK_INPUT_SCHEMA).optional(),
    verbose: VERBOSE,
  }),
  example: {
    tab_item_block_id: "<tab-paragraph-block-id>",
    label: "Filings (Verified)",
    icon: { type: "icon", icon: { name: "check", color: "green" } },
  },
  handler: tryHandler(async ({
    tab_item_block_id,
    label,
    icon,
    color,
    append_markdown,
    append_children,
    verbose,
  }) => {
    const notion = await getClient();
    const patch: Record<string, unknown> = {};
    if (label !== undefined) patch.rich_text = richText(label);
    if (icon !== undefined) patch.icon = icon;
    if (color !== undefined) patch.color = color;
    const updated = Object.keys(patch).length
      ? await notion.blocks.update(
          asSdk<UpdateBlockBody>({ block_id: tab_item_block_id, paragraph: patch })
        )
      : await notion.blocks.retrieve({ block_id: tab_item_block_id });
    const extra = toChildren(append_children, append_markdown);
    if (extra.length) {
      await appendBlockTree(notion, tab_item_block_id, extra);
    }
    return {
      ok: true,
      data: {
        block: slimBlock(updated, verbose ?? false),
        appended_children: extra.length,
      },
    };
  }),
});

register({
  name: "create_column_layout",
  access: "write",
  domain: "blocks",
  description:
    "Create a Notion `column_list` block with 2+ symmetric or asymmetric columns (validating optional `width_ratio` values in (0, 1) summing <= 1).",
  batchable: false,
  schema: z.object({
    parent_id: notionId("block"),
    columns: z
      .array(
        z.object({
          width_ratio: z.number().gt(0).lt(1).optional(),
          markdown: z.string().optional(),
          children: z.array(BLOCK_INPUT_SCHEMA).optional(),
        })
      )
      .min(2)
      .max(20),
    position: z.enum(["start", "end"]).optional(),
    after: notionId("block").optional(),
    verbose: VERBOSE,
  }).refine((input) => input.position === undefined || input.after === undefined, {
    path: ["after"],
    message: "position and after cannot be supplied together.",
  }),
  example: {
    parent_id: "<page-id>",
    columns: [
      { width_ratio: 0.35, markdown: "Sidebar" },
      { width_ratio: 0.65, markdown: "Main Content" },
    ],
  },
  handler: tryHandler(async ({ parent_id, columns, position, after, verbose }) => {
    const ratios = columns.map((c) => c.width_ratio).filter((r): r is number => typeof r === "number");
    if (ratios.length > 0 && ratios.reduce((a, b) => a + b, 0) > 1.0001) {
      return {
        ok: false,
        error: {
          code: "invalid_width_ratios",
          message: "Sum of column width_ratio values cannot exceed 1.",
          fix: "Adjust width_ratio values (e.g. 0.3 and 0.7).",
        },
      };
    }
    const notion = await getClient();
    const block: Record<string, unknown> = {
      object: "block",
      type: "column_list",
      column_list: {
        children: columns.map((c) => ({
          object: "block",
          type: "column",
          column: {
            ...(c.width_ratio !== undefined ? { width_ratio: c.width_ratio } : {}),
            children: toChildren(c.children, c.markdown),
          },
        })),
      },
    };
    const pos = position
      ? { type: position }
      : after
        ? { type: "after_block" as const, after_block: { id: after } }
        : undefined;
    const written = await appendBlockTree(notion, parent_id, [block], pos);
    return {
      ok: true,
      data: {
        column_list_block: written[0] ? slimBlock(written[0], verbose ?? false) : undefined,
        column_count: columns.length,
      },
    };
  }),
});

register({
  name: "create_callout",
  access: "write",
  domain: "blocks",
  description: "Append a styled Notion callout block with native/emoji/custom icon, background color, and optional nested blocks.",
  batchable: true,
  schema: z.object({
    parent_id: notionId("block"),
    text: z.string().min(1),
    icon: CALLOUT_ICON_SCHEMA.optional(),
    color: COLOR_SCHEMA.optional(),
    markdown: z.string().optional(),
    children: z.array(BLOCK_INPUT_SCHEMA).optional(),
    verbose: VERBOSE,
  }),
  example: {
    parent_id: "<page-id>",
    text: "HOLD GATE — Court drafts require explicit attorney review.",
    icon: { type: "icon", icon: { name: "warning", color: "orange" } },
    color: "orange_background",
  },
  handler: tryHandler(async ({ parent_id, text, icon, color, markdown, children, verbose }) => {
    const notion = await getClient();
    const kids = toChildren(children, markdown);
    const block: Record<string, unknown> = {
      object: "block",
      type: "callout",
      callout: {
        rich_text: richText(text),
        ...(icon ? { icon } : {}),
        ...(color ? { color } : {}),
        ...(kids.length ? { children: kids } : {}),
      },
    };
    const written = await appendBlockTree(notion, parent_id, [block]);
    return { ok: true, data: written[0] ? slimBlock(written[0], verbose ?? false) : undefined };
  }),
});

register({
  name: "create_toggle_section",
  access: "write",
  domain: "blocks",
  description: "Append a collapsible toggle block or toggleable heading section (H1/H2/H3) with markdown or nested blocks.",
  batchable: true,
  schema: z.object({
    parent_id: notionId("block"),
    title: z.string().min(1),
    style: z.enum(["toggle", "heading_1", "heading_2", "heading_3"]).optional(),
    color: COLOR_SCHEMA.optional(),
    markdown: z.string().optional(),
    children: z.array(BLOCK_INPUT_SCHEMA).optional(),
    verbose: VERBOSE,
  }),
  example: { parent_id: "<page-id>", title: "Detailed Methodology", style: "heading_2", markdown: "- Step 1" },
  handler: tryHandler(async ({ parent_id, title, style, color, markdown, children, verbose }) => {
    const notion = await getClient();
    const s = style ?? "toggle";
    const kids = toChildren(children, markdown);
    const body: Record<string, unknown> = {
      rich_text: richText(title),
      ...(color ? { color } : {}),
      ...(kids.length ? { children: kids } : {}),
      ...(s !== "toggle" ? { is_toggleable: true } : {}),
    };
    const written = await appendBlockTree(notion, parent_id, [{ object: "block", type: s, [s]: body }]);
    return { ok: true, data: written[0] ? slimBlock(written[0], verbose ?? false) : undefined };
  }),
});

register({
  name: "create_synced_block",
  access: "write",
  domain: "blocks",
  description: "Create an original Notion synced_block container (with children) or a reference synced_block pointing to synced_from_block_id.",
  batchable: false,
  schema: z.object({
    parent_id: notionId("block"),
    synced_from_block_id: notionId("block").optional().describe("Omit for original synced block; pass ID to mirror an existing synced_block."),
    markdown: z.string().optional(),
    children: z.array(BLOCK_INPUT_SCHEMA).optional(),
    verbose: VERBOSE,
  }),
  example: { parent_id: "<page-id>", markdown: "Shared navigation header" },
  handler: tryHandler(async ({ parent_id, synced_from_block_id, markdown, children, verbose }) => {
    const notion = await getClient();
    const kids = synced_from_block_id ? [] : toChildren(children, markdown);
    const block: Record<string, unknown> = {
      object: "block",
      type: "synced_block",
      synced_block: {
        synced_from: synced_from_block_id ? { type: "block_id", block_id: synced_from_block_id } : null,
        ...(kids.length ? { children: kids } : {}),
      },
    };
    const written = await appendBlockTree(notion, parent_id, [block]);
    return { ok: true, data: written[0] ? slimBlock(written[0], verbose ?? false) : undefined };
  }),
});

register({
  name: "create_mermaid_diagram",
  access: "write",
  domain: "blocks",
  description: "Append a native Notion Mermaid code diagram block with syntax sanity validation.",
  batchable: true,
  schema: z.object({
    parent_id: notionId("block"),
    diagram: z.string().min(1).describe("Mermaid diagram syntax (e.g. flowchart TD; A-->B)."),
    caption: z.string().optional(),
    verbose: VERBOSE,
  }),
  example: { parent_id: "<page-id>", diagram: "flowchart LR\n  Intake --> Verified" },
  handler: tryHandler(async ({ parent_id, diagram, caption, verbose }) => {
    const trimmed = diagram.trim();
    if (!/^(?:flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|gitGraph|journey|mindmap|timeline)\b/m.test(trimmed)) {
      return {
        ok: false,
        error: {
          code: "invalid_mermaid_syntax",
          message: "Mermaid diagram must start with a recognized header (flowchart, sequenceDiagram, erDiagram, gantt, timeline, etc.).",
          fix: "Prefix the diagram with a valid Mermaid type header.",
        },
      };
    }
    const notion = await getClient();
    const block: Record<string, unknown> = {
      object: "block",
      type: "code",
      code: {
        language: "mermaid",
        rich_text: richText(trimmed),
        ...(caption ? { caption: richText(caption) } : {}),
      },
    };
    const written = await appendBlockTree(notion, parent_id, [block]);
    return { ok: true, data: written[0] ? slimBlock(written[0], verbose ?? false) : undefined };
  }),
});

register({
  name: "create_equation",
  access: "write",
  domain: "blocks",
  description: "Append a native Notion mathematical equation block (KaTeX expression).",
  batchable: true,
  schema: z.object({
    parent_id: notionId("block"),
    expression: z.string().min(1),
    verbose: VERBOSE,
  }),
  example: { parent_id: "<page-id>", expression: "\\frac{a}{b} = c" },
  handler: tryHandler(async ({ parent_id, expression, verbose }) => {
    const notion = await getClient();
    const written = await appendBlockTree(notion, parent_id, [
      { object: "block", type: "equation", equation: { expression } },
    ]);
    return { ok: true, data: written[0] ? slimBlock(written[0], verbose ?? false) : undefined };
  }),
});
