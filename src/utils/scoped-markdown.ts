// Read-only, generic heading-scoped Notion Markdown. This is NOT native block
// provenance: every call fetches complete page Markdown twice, then slices it.
import { createHash } from "node:crypto";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Heading, PhrasingContent, Root } from "mdast";

export class ScopedMarkdownError extends Error {
  constructor(public readonly code: string, message: string, public readonly fix?: string) {
    super(message);
    this.name = "ScopedMarkdownError";
  }
}

export type MarkdownSource = {
  markdown: string;
  truncated: boolean;
  unknown_block_ids: string[];
  content_warnings?: readonly unknown[];
};

const parser = unified().use(remarkParse).use(remarkGfm);
const sha256 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex");

function headingTextOf(nodes: readonly PhrasingContent[]): string {
  return nodes.map((node) => {
    if (node.type === "image") return node.alt ?? "";
    if ("value" in node && typeof node.value === "string") return node.value;
    if ("children" in node && Array.isArray(node.children)) {
      return headingTextOf(node.children as PhrasingContent[]);
    }
    return "";
  }).join("").replace(/\s+/g, " ").trim();
}

type HeadingPosition = { text: string; level: number; offset: number };
function pageHeadings(markdown: string): HeadingPosition[] {
  const document = parser.parse(markdown) as Root;
  // GFM does not track Notion-specific unindented XML-like containers across
  // blank lines, nor does it treat styled <h2> blocks as Markdown headings.
  // Refuse ambiguous native structures rather than silently mis-scope them.
  // Root HTML nodes exclude literal tags inside fenced code or blockquotes.
  const nativeBoundary = /^\s*<\/?(?:h[1-6]|toggle|callout|quote|columns?|tabs?|synced[-_]block(?:[-_]reference)?|meeting-notes(?:-section-[\w-]+)?|details|table|ul|ol|li|todo|unknown)(?=[\s/>])/im;
  if (document.children.some((node) => node.type === "html" &&
      !node.value.trimStart().startsWith("<!--") && nativeBoundary.test(node.value))) {
    throw new ScopedMarkdownError("unsupported_heading_structure",
      "Cannot establish heading boundaries in native Notion containers or styled headings; use an unscoped Markdown or block read.");
  }
  // Ordinary top-level Markdown headings count; code and quoted headings do not.
  return document.children.filter((node): node is Heading => node.type === "heading")
    .map((node) => ({
      text: headingTextOf(node.children),
      level: node.depth,
      offset: node.position?.start.offset ?? -1,
    }));
}

function completeSource(value: MarkdownSource): string {
  if (!value || typeof value.markdown !== "string" ||
      value.truncated !== false || !Array.isArray(value.unknown_block_ids) ||
      value.unknown_block_ids.length !== 0 ||
      (value.content_warnings?.length ?? 0) !== 0) {
    throw new ScopedMarkdownError("incomplete_page",
      "Complete Notion Markdown is required; truncated, unknown or warned content is not accepted.");
  }
  if (value.markdown.length > 1_000_000) {
    throw new ScopedMarkdownError("page_too_large",
      "Page exceeds the bounded full-source limit; narrow through another supported source operation.");
  }
  return value.markdown;
}

export async function compileScopedMarkdownContext({
  pageId, headingText, readMarkdown, headingLevel, maxChars = 100_000,
}: {
  pageId: string;
  headingText: string;
  readMarkdown: (pageId: string) => Promise<MarkdownSource>;
  headingLevel?: number;
  maxChars?: number;
}) {
  if (!pageId.trim() || typeof readMarkdown !== "function") {
    throw new ScopedMarkdownError("invalid_request", "Page and Markdown reader are required.");
  }
  if (!headingText?.trim() || headingText.length > 180 || /[\r\n]/.test(headingText)) {
    throw new ScopedMarkdownError("invalid_heading", "Select one nonempty heading of at most 180 characters.");
  }

  if (headingLevel !== undefined &&
      (!Number.isInteger(headingLevel) || headingLevel < 1 || headingLevel > 6)) {
    throw new ScopedMarkdownError("invalid_level", "Heading level must be 1 through 6.");
  }
  if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 100_000) {
    throw new ScopedMarkdownError("invalid_limit", "Maximum returned characters must be 1 through 100000.");
  }
  const first = completeSource(await readMarkdown(pageId));
  const second = completeSource(await readMarkdown(pageId));
  if (first !== second) {
    throw new ScopedMarkdownError("source_changed_during_read",
      "Two complete Markdown snapshots differed; do not use a stale selection.");
  }
  const headings = pageHeadings(first);
  if (headings.some((h) => h.offset < 0)) {
    throw new ScopedMarkdownError("unpositioned_heading", "Cannot establish a complete section boundary.");
  }
  const target = headingText.trim().replace(/\s+/g, " ");
  const matches = headings.filter((h) =>
    h.text === target && (headingLevel === undefined || h.level === headingLevel));
  if (!matches.length) {
    throw new ScopedMarkdownError("heading_not_found", "The exact top-level heading was not found.");
  }
  if (matches.length !== 1) {
    throw new ScopedMarkdownError("ambiguous_heading",
      "Multiple matching headings found; select a unique heading or heading level.");
  }

  const selected = matches[0];
  const following = headings.find((h) =>
    h.offset > selected.offset && h.level <= selected.level);
  const content = first.slice(selected.offset, following?.offset ?? first.length).trimEnd();
  if (content.length > maxChars) {
    throw new ScopedMarkdownError("section_too_large",
      "The selected section exceeds max_chars; read a narrower section.");
  }
  return {
    page_id: pageId,
    heading_text: selected.text,
    heading_level: selected.level,
    content,
    content_sha256: sha256(content),
    full_page_sha256: sha256(first),
    read_count: 2,
    markdown_snapshot_verified: true,
    native_block_provenance_verified: false,
    attachment_bytes_verified: false,
    source_completeness: "two_equal_complete_markdown_reads",
    caveat: "Text-only snapshot equality. Not native block provenance, independent attachment verification, permissions, or transactional point-in-time consistency.",
  };
}

// Verified independent selector retained from the PR39 source branch.
function visibleHeading(nodes: readonly PhrasingContent[]): string | undefined {
  let uncertain = false;
  const walk = (children: readonly PhrasingContent[]): string => children.map((node) => {
    if (node.type === "html") { uncertain = true; return ""; }
    if (node.type === "image") return node.alt ?? "";
    if ("value" in node && typeof node.value === "string") return node.value;
    if ("children" in node && Array.isArray(node.children))
      return walk(node.children as PhrasingContent[]);
    return "";
  }).join("");
  const raw = walk(nodes).replace(/\s+/g, " ").trim();
  if (uncertain) return undefined;
  // Selectors are capped at 180 characters; no need to process giant heading
  // attribute suffixes or run regexes over unbounded nonmatching headings.
  if (raw.length > 512) return raw;
  // Notion v1 renders heading options as trailing {color="blue"} or
  // {toggle="true"}. Remove only attribute-shaped suffixes, not prose braces.
  return raw.replace(/\s+\{[A-Za-z_][\w-]*=(?:"[^"]*"|'[^']*'|[^\s{}]+)(?:\s+[A-Za-z_][\w-]*=(?:"[^"]*"|'[^']*'|[^\s{}]+))*\}$/, "").trim();
}

function headings(document: Root): HeadingPosition[] {
  return document.children.filter((node): node is Heading => node.type === "heading")
    .map((node) => ({
      text: visibleHeading(node.children) ?? "",
      level: node.depth,
      offset: node.position?.start.offset ?? -1,
    }));
}

// Heading nodes may be emitted inside inline native HTML opened in an earlier
// section. Scan HTML *across the full AST* before trusting either boundary.
function crossesNativeHtmlBoundary(document: Root, boundaries: number[]): boolean {
  const tags: { offset: number; name: string; close: boolean }[] = [];
  const walk = (node: { type: string; value?: unknown; position?: { start: { offset?: number } }; children?: unknown }) => {
    if (node.type === "code" || node.type === "inlineCode") return;
    if (node.type === "html" && typeof node.value === "string") {
      const raw = node.value;
      // Scan once, preserving source offsets and respecting quoted attributes.
      // Regex searches for a comment/tag terminator can rescan malformed input
      // quadratically, and a quoted fake closing tag must never pop the stack.
      let cursor = 0;
      while (cursor < raw.length) {
        const start = raw.indexOf("<", cursor);
        if (start < 0) break;
        if (raw.startsWith("<!--", start)) {
          const end = raw.indexOf("-->", start + 4);
          if (end < 0) break;
          cursor = end + 3;
          continue;
        }
        cursor = start + 1;
        const close = raw[cursor] === "/";
        if (close) cursor++;
        const nameStart = cursor;
        if (!/[A-Za-z]/.test(raw[cursor] ?? "")) continue;
        cursor++;
        while (/[\w:-]/.test(raw[cursor] ?? "")) cursor++;
        const name = raw.slice(nameStart, cursor).toLowerCase();
        if (!/[\s/>]/.test(raw[cursor] ?? "")) continue;

        let quote = "";
        let lastNonSpace = "";
        while (cursor < raw.length) {
          const ch = raw[cursor];
          if (quote) {
            if (ch === quote) quote = "";
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === ">" || ch === "<") {
            break;
          } else if (!/\s/.test(ch)) {
            lastNonSpace = ch;
          }
          cursor++;
        }
        const complete = raw[cursor] === ">" && !quote;
        if (complete) cursor++;
        if (complete && (lastNonSpace === "/" ||
            /^(?:br|hr|img|input|meta|link|source|wbr)$/.test(name))) continue;
        // A malformed opening tag remains an uncertain boundary; a malformed
        // closing tag cannot clear an open container.
        if (!complete && close) continue;
        tags.push({ offset: (node.position?.start.offset ?? -1) + start, name, close });
      }
    }
    if (Array.isArray(node.children)) for (const child of node.children)
      if (child && typeof child === "object" && "type" in child) walk(child as typeof node);
  };
  for (const node of document.children) walk(node);
  tags.sort((a, b) => a.offset - b.offset);
  let index = 0;
  const stack: string[] = [];
  for (const boundary of [...boundaries].sort((a, b) => a - b)) {
    while (index < tags.length && tags[index].offset < boundary) {
      const tag = tags[index++];
      if (!tag.close) stack.push(tag.name);
      else if (stack[stack.length - 1] === tag.name) stack.pop();
    }
    if (stack.length) return true;
  }
  return false;
}

// Only the selected section is checked. A native table/toggle/callout in
// another section must not block an otherwise safe read.
function hasAmbiguousNativeHtml(markdown: string): boolean {
  const tree = parser.parse(markdown) as Root;
  const visit = (node: { type: string; value?: unknown; children?: unknown }): boolean => {
    if (node.type === "code" || node.type === "inlineCode") return false;
    if (node.type === "html" && typeof node.value === "string") {
      // Comments cannot change heading scope. Self-closing Notion mention
      // tags are inline metadata, not native block containers.
      // Linear comment removal. A repeatedly unmatched "<!--" sequence
      // must never cause quadratic scans on attacker-controlled page content.
      const raw = node.value;
      let pos = 0;
      let stripped = "";
      while (pos < raw.length) {
        const begin = raw.indexOf("<!--", pos);
        if (begin < 0) { stripped += raw.slice(pos); break; }
        stripped += raw.slice(pos, begin);
        const end = raw.indexOf("-->", begin + 4);
        if (end < 0) { stripped += raw.slice(begin); break; }
        pos = end + 3;
      }
      stripped = stripped.trim();
      if (stripped && !/^<mention(?:-[\w-]+)?\b[^>]*\/>$/.test(stripped)) return true;
    }
    return Array.isArray(node.children) && node.children.some((child) =>
      !!child && typeof child === "object" && "type" in child &&
      visit(child as { type: string; value?: unknown; children?: unknown }));
  };
  return tree.children.some(visit);
}

export function selectMarkdownSection(
  source: MarkdownSource, headingText: string, headingLevel?: number, maxChars = 100_000
): { markdown: string; heading_text: string; heading_level: number } {
  if (!headingText?.trim() || headingText.length > 180 || /[\r\n]/.test(headingText))
    throw new ScopedMarkdownError("invalid_heading", "Select one nonempty heading of at most 180 characters.", "Pass exact visible heading text.");
  if (headingLevel !== undefined && (!Number.isInteger(headingLevel) || headingLevel < 1 || headingLevel > 6))
    throw new ScopedMarkdownError("invalid_level", "Heading level must be 1 through 6.", "Pass heading_level 1..6 or omit it.");

  if (!Number.isInteger(maxChars) || maxChars < 1 || maxChars > 100_000)
    throw new ScopedMarkdownError("invalid_limit", "max_chars must be 1..100000.", "Choose a bounded max_chars value.");
  if (!source || typeof source.markdown !== "string" || source.truncated !== false ||
      !Array.isArray(source.unknown_block_ids) || source.unknown_block_ids.length > 0 ||
      (source.content_warnings !== undefined &&
       (!Array.isArray(source.content_warnings) || source.content_warnings.length > 0)))
    throw new ScopedMarkdownError("incomplete_page",
      "Notion did not return complete Markdown; cannot establish reliable section boundaries.",
      "Use get_page_markdown without heading or read blocks directly to investigate missing content.");
  const text = source.markdown;
  if (text.length > 1_000_000)
    throw new ScopedMarkdownError("page_too_large", "Page exceeds the bounded parser input.",
      "Use native block reads for oversized pages.");
  // GFM has no frontmatter grammar. A leading YAML/TOML delimiter can
  // turn metadata into apparent document headings. Do not guess whether a
  // leading thematic break is metadata or content; use the full read instead.
  if (/^\uFEFF?(?:---|\+\+\+)[ \t]*(?:\r\n|\n|\r|$)/.test(text))
    throw new ScopedMarkdownError("unsupported_heading_structure",
      "Leading frontmatter-like delimiter makes visible heading boundaries ambiguous.",
      "Use get_page_markdown without heading or read native blocks.");
  const document = parser.parse(text) as Root;
  const all = headings(document);
  if (all.some((h) => h.offset < 0))
    throw new ScopedMarkdownError("unpositioned_heading", "Markdown heading offsets are unavailable.",
      "Use an unscoped Markdown read or native block reads.");
  const target = headingText.trim().replace(/\s+/g, " ").normalize("NFC");
  const matches = all.filter((h) => h.text.normalize("NFC") === target &&
    (headingLevel === undefined || h.level === headingLevel));
  if (!matches.length)
    throw new ScopedMarkdownError("heading_not_found", "The exact heading was not found.",
      "Check the visible heading spelling or heading_level.");
  if (matches.length > 1)
    throw new ScopedMarkdownError("ambiguous_heading", "Multiple matching headings were found.",
      "Select a unique heading or provide heading_level.");

  const selected = matches[0];
  const next = all.find((h) => h.offset > selected.offset && h.level <= selected.level);
  if (crossesNativeHtmlBoundary(document, [selected.offset, next?.offset ?? text.length]))
    throw new ScopedMarkdownError("unsupported_heading_structure",
      "A native HTML container crosses the selected heading boundary.",
      "Use an unscoped Markdown or native block read for this section.");
  const section = text.slice(selected.offset, next?.offset ?? text.length).trimEnd();
  if (section.length > maxChars)
    throw new ScopedMarkdownError("section_too_large", "Selected section exceeds max_chars.",
      "Use a narrower heading or increase max_chars within the allowed limit.");
  if (hasAmbiguousNativeHtml(section))
    throw new ScopedMarkdownError("unsupported_heading_structure",
      "The selected section contains native HTML that could make heading boundaries ambiguous.",
      "Use an unscoped Markdown or block read for this section.");
  return { markdown: section, heading_text: selected.text, heading_level: selected.level };
}
