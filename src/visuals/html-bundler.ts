import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
const readbackRenderClock = new AsyncLocalStorage<string>();
// Trusted worker-only deterministic rerender of a previously generated visual.
export function withReadbackRenderTimestamp<T>(timestamp:string,render:()=>T):T {
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(timestamp)||new Date(timestamp).toISOString()!==timestamp)throw Error("invalid render timestamp");
  return readbackRenderClock.run(timestamp,render);
}
import { stableStringify } from "../utils/stable-json.js";
import { inspectHtmlPolicy } from "./html-policy.js";

export const DEFAULT_MAX_HTML_BYTES = 4_500_000; // Safe margin beneath Notion's 5 MiB free workspace cap

export interface HtmlComponentMetadata {
  component_id: string;
  version: string;
  title?: string;
  generated_at: string;
  stale_after_seconds?: number;
  source_ids?: string[];
  sha256: string;
  content_sha256?: string; // Stable semantic input digest; sha256 remains the exact HTML byte digest.
  size_bytes: number;
}

export interface BundleHtmlInput {
  component_id: string;
  version?: string;
  title?: string;
  html?: string;
  css?: string;
  js?: string;
  data?: unknown;
  stale_after_seconds?: number;
  source_ids?: string[];
  theme?: "auto" | "light" | "dark";
  previous_version?: string;
}

export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface HtmlValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  metadata?: Partial<HtmlComponentMetadata>;
  size_bytes: number;
  sha256: string;
}

const DISALLOWED_PATTERNS: ReadonlyArray<{ code: string; pattern: RegExp; message: string; severity: "error" | "warning" }> = [
  {
    code: "external_script_src",
    pattern: /<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i,
    message: "External <script src='https://...'> is prohibited; bundle all JS inline for Notion sandbox & privacy compliance.",
    severity: "error",
  },
  {
    code: "external_stylesheet_link",
    pattern: /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i,
    message: "External <link href='https://...'> is prohibited; inline all CSS styles.",
    severity: "error",
  },
  {
    code: "external_network_call",
    pattern: /\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource)\s*\(/,
    message: "Runtime network APIs (fetch/XHR/WebSocket/EventSource/sendBeacon) are prohibited in self-contained components.",
    severity: "error",
  },
  {
    code: "dynamic_code_eval",
    pattern: /\b(?:eval|Function)\s*\(/,
    message: "Dynamic code execution via eval() or new Function() violates strict sandbox CSP.",
    severity: "error",
  },
  {
    code: "secret_token_leak",
    pattern: /\b(?:ntn_[A-Za-z0-9]{12,}|secret_[A-Za-z0-9]{12,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/,
    message: "Potential API token or credential detected inside HTML payload.",
    severity: "error",
  },
  {
    code: "external_form_post",
    pattern: /<form\b[^>]*\baction\s*=\s*["']https?:\/\//i,
    message: "External form submission URLs are disallowed to prevent workspace data exfiltration.",
    severity: "error",
  },
  {
    code: "active_embedded_content",
    pattern: /<(?:iframe|object|embed|base|frame|frameset)\b/i,
    message: "Nested browsing contexts, embedded active objects and base URL overrides are not allowed.",
    severity: "error",
  },
  {
    code: "inline_event_handler",
    pattern: /<[^>]+\s+on[a-z]+\s*=/i,
    message: "Inline HTML and SVG event-handler attributes are prohibited.",
    severity: "error",
  },
  {
    code: "dangerous_url_scheme",
    pattern: /(?:javascript\s*:|vbscript\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml))/i,
    message: "Scriptable and executable URL schemes are prohibited.",
    severity: "error",
  },
  {
    code: "external_css_resource",
    pattern: /(?:@import\b|url\s*\(\s*["']?\s*(?:https?:|\/\/))/i,
    message: "External CSS imports and remote CSS URL resources are prohibited.",
    severity: "error",
  },
  {
    code: "external_media_resource",
    pattern: /<(?:img|source|audio|video|image|use|link)\b[^>]*\b(?:src|href|srcset|xlink:href)\s*=\s*["']?\s*(?:https?:|\/\/)/i,
    message: "Remote image, SVG, audio, video and link resources are prohibited.",
    severity: "error",
  },
  {
    code: "form_or_navigation",
    pattern: /<(?:form|meta\s+[^>]*http-equiv\s*=\s*["']?refresh)\b|\b(?:window\.(?:top|parent|opener)|document\.cookie|localStorage|sessionStorage)\b/i,
    message: "Form submission, refresh navigation, parent-frame access, cookies and browser storage are prohibited.",
    severity: "error",
  },
  {
    code: "script_driven_navigation",
    pattern: /\b(?:window|document|globalThis|self|top|parent)\s*(?:\.\s*(?:location|open)\b|\[\s*["\x27](?:location|open)["\x27]\s*\])|\b(?:location\s*(?:=|\.\s*(?:assign|replace|reload|href)\b)|navigation\s*\.\s*navigate\b|history\s*\.\s*(?:pushState|replaceState)\b)/i,
    message: "Direct browser navigation APIs are not permitted in standalone HTML components; static inspection cannot prove script safety.",
    severity: "error",
  },
  {
    code: "inline_document_write",
    pattern: /\bdocument\.write\s*\(/,
    message: "document.write() is discouraged inside sandboxed iframes; use DOM element APIs.",
    severity: "warning",
  },
];

export function computeHtmlDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data ?? null)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

export function extractHtmlMetadata(html: string): Partial<HtmlComponentMetadata> {
  const commentMatch = html.match(/<!--\s*NN_META:(\{[^]*?\})\s*-->/);
  if (commentMatch) {
    try {
      const parsed = JSON.parse(commentMatch[1]) as Partial<HtmlComponentMetadata>;
      return parsed;
    } catch {
      /* fall through to data-attribute extraction */
    }
  }
  const attr = (name: string): string | undefined => {
    const m = html.match(new RegExp(`data-nn-${name}="([^"]*)"`, "i"));
    return m?.[1];
  };
  const component_id = attr("component-id");
  const version = attr("version");
  const generated_at = attr("generated-at");
  const staleRaw = attr("stale-after");
  const sourceRaw = attr("source-ids");
  const sha256 = attr("sha256") ?? computeHtmlDigest(html);
  return {
    ...(component_id ? { component_id } : {}),
    ...(version ? { version } : {}),
    ...(generated_at ? { generated_at } : {}),
    ...(staleRaw && Number.isFinite(Number(staleRaw)) ? { stale_after_seconds: Number(staleRaw) } : {}),
    ...(sourceRaw ? { source_ids: sourceRaw.split(",").filter(Boolean) } : {}),
    sha256,
    size_bytes: Buffer.byteLength(html, "utf8"),
  };
}

export function validateHtmlBundle(
  html: string,
  maxBytes: number = DEFAULT_MAX_HTML_BYTES
): HtmlValidationResult {
  const issues: ValidationIssue[] = [];
  const size_bytes = Buffer.byteLength(html, "utf8");
  const sha256 = computeHtmlDigest(html);

  if (!html.trim()) {
    issues.push({ severity: "error", code: "empty_html", message: "HTML payload cannot be empty." });
  }
  if (size_bytes > maxBytes) {
    issues.push({
      severity: "error",
      code: "bundle_too_large",
      message: `HTML bundle is ${size_bytes} bytes, exceeding safe upload cap of ${maxBytes} bytes.`,
    });
  } else if (size_bytes > maxBytes * 0.85) {
    issues.push({
      severity: "warning",
      code: "bundle_near_limit",
      message: `HTML bundle (${size_bytes} bytes) is over 85% of the workspace embed limit.`,
    });
  }

  for (const rule of DISALLOWED_PATTERNS) {
    if (rule.pattern.test(html)) {
      issues.push({ severity: rule.severity, code: rule.code, message: rule.message });
    }
  }
  // Parse as HTML5 to resolve entity-encoded attributes and malformed SVG/tag recovery.
  // The raw regex rules above remain supplemental, not the trust boundary.
  issues.push(...inspectHtmlPolicy(html));

  if (!/<meta[^>]+http-equiv=["']Content-Security-Policy["']/i.test(html)) {
    issues.push({
      severity: "warning",
      code: "missing_csp_meta",
      message: "HTML document does not declare a restrictive self-contained Content-Security-Policy meta tag.",
    });
  }

  const metadata = extractHtmlMetadata(html);
  return {
    valid: !issues.some((i) => i.severity === "error"),
    issues,
    metadata,
    size_bytes,
    sha256,
  };
}

const BASE_THEME_CSS = `
:root {
  --nn-bg: #ffffff;
  --nn-surface: #f7f7f5;
  --nn-border: rgba(15, 23, 42, 0.12);
  --nn-text: #1f2328;
  --nn-muted: #64748b;
  --nn-accent: #2563eb;
  --nn-ok: #16a34a;
  --nn-warn: #d97706;
  --nn-danger: #dc2626;
}
@media (prefers-color-scheme: dark) {
  :root[data-theme="auto"] {
    --nn-bg: #191919;
    --nn-surface: #252525;
    --nn-border: rgba(255, 255, 255, 0.14);
    --nn-text: #e6e6e6;
    --nn-muted: #9ca3af;
    --nn-accent: #60a5fa;
    --nn-ok: #4ade80;
    --nn-warn: #fbbf24;
    --nn-danger: #f87171;
  }
}
:root[data-theme="dark"] {
  --nn-bg: #191919;
  --nn-surface: #252525;
  --nn-border: rgba(255, 255, 255, 0.14);
  --nn-text: #e6e6e6;
  --nn-muted: #9ca3af;
  --nn-accent: #60a5fa;
  --nn-ok: #4ade80;
  --nn-warn: #fbbf24;
  --nn-danger: #f87171;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: var(--nn-bg); color: var(--nn-text); font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; font-size: 14px; line-height: 1.45; }
.nn-shell { padding: 14px 16px; max-width: 100%; }
.nn-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
.nn-meta-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 11px; color: var(--nn-muted); margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--nn-border); }
.nn-badge { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border-radius: 999px; border: 1px solid var(--nn-border); background: var(--nn-surface); font-size: 11px; font-weight: 500; }
.nn-badge-stale { color: var(--nn-warn); border-color: var(--nn-warn); }
.nn-theme-btn { cursor: pointer; background: var(--nn-surface); color: var(--nn-text); border: 1px solid var(--nn-border); border-radius: 6px; padding: 3px 8px; font-size: 11px; }
`;

export function bundleHtmlComponent(input: BundleHtmlInput): {
  html: string;
  metadata: HtmlComponentMetadata;
  validation: HtmlValidationResult;
} {
  const version = input.version ?? "1.0.0";
  const generated_at = readbackRenderClock.getStore() ?? new Date().toISOString();
  const theme = input.theme ?? "auto";
  const sourceIds = input.source_ids ?? [];
  const rawInnerHtml = input.html ?? '<div id="nn-root"></div>';
  // Excludes rendering clock and generated metadata; stable across equivalent renders.
  const content_sha256 = computeHtmlDigest(stableStringify({
    component_id: input.component_id, version, title: input.title,
    html: rawInnerHtml, css: input.css, js: input.js, data: input.data,
    source_ids: sourceIds, stale_after_seconds: input.stale_after_seconds,
    theme, previous_version: input.previous_version,
  }));

  // If caller already supplied a full HTML document, inject metadata & CSP if absent.
  const isFullDoc = /<!doctype\s+html|<html\b/i.test(rawInnerHtml);
  let documentHtml: string;

  if (isFullDoc) {
    documentHtml = rawInnerHtml;
  } else {
    const title = escapeHtml(input.title ?? input.component_id);
    const dataScript =
      input.data !== undefined
        ? `<script id="nn-data" type="application/json">${safeJsonForScript(input.data)}</script>`
        : "";
    const userScript = input.js ? `<script>${input.js}</script>` : "";
    const staleScript = `
<script>
(function(){
  var btn = document.getElementById("nn-theme-toggle");
  if (btn) {
    btn.addEventListener("click", function(){
      var root = document.documentElement;
      var cur = root.getAttribute("data-theme") || "auto";
      var next = cur === "dark" ? "light" : (cur === "light" ? "dark" : "dark");
      root.setAttribute("data-theme", next);
      btn.textContent = "Theme: " + next;
    });
  }
  var banner = document.getElementById("nn-freshness-badge");
  var gen = "${generated_at}";
  var staleSec = ${typeof input.stale_after_seconds === "number" ? input.stale_after_seconds : "null"};
  function updateFreshness() {
    if (!banner) return;
    var ageSec = Math.max(0, Math.floor((Date.now() - Date.parse(gen)) / 1000));
    if (staleSec !== null && ageSec > staleSec) {
      banner.classList.add("nn-badge-stale");
      banner.textContent = "Stale (" + ageSec + "s old) — run refresh_html_block";
    } else {
      banner.classList.remove("nn-badge-stale");
      banner.textContent = "Fresh • Snapshot v${escapeHtml(version)} • " + gen.slice(0, 19).replace("T", " ") + " UTC";
    }
  }
  updateFreshness();
  if (staleSec !== null) setInterval(updateFreshness, 15000);
})();
</script>`;

    documentHtml = `<!doctype html>
<html lang="en" data-theme="${theme}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" />
  <title>${title}</title>
  <style>${BASE_THEME_CSS}\n${input.css ?? ""}</style>
</head>
<body data-nn-component-id="${escapeHtml(input.component_id)}" data-nn-version="${escapeHtml(version)}" data-nn-generated-at="${generated_at}"${typeof input.stale_after_seconds === "number" ? ` data-nn-stale-after="${input.stale_after_seconds}"` : ""}${sourceIds.length ? ` data-nn-source-ids="${escapeHtml(sourceIds.join(","))}"` : ""}>
  <main class="nn-shell">
    ${rawInnerHtml}
    <footer class="nn-meta-bar">
      <span id="nn-freshness-badge" class="nn-badge">Snapshot v${escapeHtml(version)}</span>
      <span class="nn-badge">ID: ${escapeHtml(input.component_id)}</span>
      ${sourceIds.length ? `<span class="nn-badge">Sources: ${sourceIds.length}</span>` : ""}
      ${input.previous_version ? `<span class="nn-badge">Prev: v${escapeHtml(input.previous_version)}</span>` : ""}
      <button id="nn-theme-toggle" class="nn-theme-btn" type="button">Theme: ${theme}</button>
    </footer>
  </main>
  ${dataScript}
  ${userScript}
  ${staleScript}
</body>
</html>`;
  }

  const preHash = computeHtmlDigest(documentHtml);
  const metaJson = JSON.stringify({
    component_id: input.component_id,
    version,
    title: input.title,
    generated_at,
    ...(typeof input.stale_after_seconds === "number"
      ? { stale_after_seconds: input.stale_after_seconds }
      : {}),
    ...(sourceIds.length ? { source_ids: sourceIds } : {}),
    sha256: preHash,
    content_sha256,
  });
  const finalHtml = `${documentHtml}\n<!-- NN_META:${metaJson} -->\n`;
  const sha256 = computeHtmlDigest(finalHtml);
  const size_bytes = Buffer.byteLength(finalHtml, "utf8");
  const metadata: HtmlComponentMetadata = {
    component_id: input.component_id,
    version,
    ...(input.title ? { title: input.title } : {}),
    generated_at,
    ...(typeof input.stale_after_seconds === "number"
      ? { stale_after_seconds: input.stale_after_seconds }
      : {}),
    ...(sourceIds.length ? { source_ids: sourceIds } : {}),
    sha256,
    content_sha256,
    size_bytes,
  };
  const validation = validateHtmlBundle(finalHtml);
  return { html: finalHtml, metadata, validation };
}
