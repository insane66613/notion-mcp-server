import { parse } from "parse5";

export interface HtmlPolicyIssue {
  severity: "error";
  code: string;
  message: string;
}

interface HtmlNode {
  nodeName: string;
  tagName?: string;
  value?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: HtmlNode[];
  content?: HtmlNode;
}

const BLOCKED_TAGS = new Set([
  "iframe", "object", "embed", "base", "frame", "frameset",
  "form", "foreignobject", "link",
]);
const RESOURCE_ATTRS = new Set([
  "src", "srcset", "href", "xlink:href", "poster", "action",
  "formaction", "ping", "cite", "background", "data", "manifest",
]);
const normalizeUrl = (value: string): string =>
  value.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase();

/** HTML5 attribute decoding and parser recovery happen before checking URLs. */
export function inspectHtmlPolicy(html: string): HtmlPolicyIssue[] {
  const issues: HtmlPolicyIssue[] = [];
  let csp: string | undefined;
  const report = (code: string, message: string) =>
    issues.push({ severity: "error", code, message });

  const safeNotionNavigation = (tag: string | undefined, name: string, value: string, attrs: Map<string, string>): boolean => {
    if (tag !== "a" || name !== "href") return false;
    if (attrs.get("target") !== "_blank") return false;
    const rel = (attrs.get("rel") ?? "").toLowerCase().split(/\s+/);
    if (!rel.includes("noopener") || !rel.includes("noreferrer")) return false;
    try {
      const url = new URL(value);
      return url.protocol === "https:" &&
        ["notion.so", "www.notion.so", "app.notion.com"].includes(url.hostname) &&
        !url.username && !url.password && !url.search &&
        /[0-9a-f]{32}$/i.test(url.pathname.replace(/-/g, ""));
    } catch {
      return false;
    }
  };

  const inspectCss = (value: string) => {
    // Deliberately reject all CSS escapes and URL constructs, including data URLs.
    // Self-contained visual components do not require fetched CSS assets.
    if (/\\|\/\*|@\s*import\b|url\s*\(|(?:https?:)?\/\//i.test(value)) {
      report("unsafe_css_construct", "CSS escapes, comments, imports, URLs and remote resources are not allowed.");
    }
  };

  const walk = (node: HtmlNode): void => {
    const tag = node.tagName?.toLowerCase();
    if (tag && BLOCKED_TAGS.has(tag)) {
      report("active_html_element", "Active embeds, forms, foreignObject and external link elements are prohibited.");
    }
    const attrs = new Map((node.attrs ?? []).map((a) => [a.name.toLowerCase(), a.value]));
    if (tag === "meta") {
      const equiv = attrs.get("http-equiv")?.toLowerCase();
      if (equiv === "refresh") report("meta_refresh", "Meta refresh/navigation is prohibited.");
      if (equiv === "content-security-policy") csp = attrs.get("content");
    }
    for (const attr of node.attrs ?? []) {
      const name = attr.name.toLowerCase();
      const value = attr.value;
      if (/^on[a-z]+$/.test(name)) {
        report("inline_event_handler", "HTML and SVG event-handler attributes are prohibited.");
      }
      if (name === "srcdoc") report("active_html_element", "srcdoc is prohibited.");
      if (name === "style") inspectCss(value);
      if (!RESOURCE_ATTRS.has(name)) continue;
      const compact = normalizeUrl(value);
      if (/^(javascript|vbscript):/.test(compact)) {
        report("dangerous_url_scheme", "Executable URL schemes are prohibited.");
      }
      if (compact.startsWith("data:")) {
        const safeImage = (tag === "img" || tag === "image") &&
          name === "src" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(compact);
        if (!safeImage) report("dangerous_url_scheme", "Data URLs require an inline raster image allowlist.");
      } else if (/^(?:https?:|ftp:|\/\/|\/[^/]|\.\.?\/)/.test(compact)) {
        if (!safeNotionNavigation(tag, name, value, attrs)) {
          report("external_resource_url", "Remote or relative resource-bearing URLs are prohibited, except safe Notion navigation links.");
        }
      }
      if (tag === "script" && name === "src") {
        report("external_script_src", "Scripts must be inline and controlled by the component renderer.");
      }
    }
    if (tag === "style") {
      for (const child of node.childNodes ?? []) inspectCss(child.value ?? "");
    }
    for (const child of node.childNodes ?? []) walk(child);
    if (node.content) walk(node.content);
  };

  walk(parse(html) as unknown as HtmlNode);
  if (!csp || !/\bdefault-src\s+'none'\s*(?:;|$)/i.test(csp)) {
    report("unrestricted_csp", "A restrictive default-src 'none' CSP meta directive is required.");
  }
  if (csp) {
    const sourceAllowlist: Record<string, string[]> = {
      "default-src": ["'none'"],
      "script-src": ["'none'", "'unsafe-inline'"],
      "style-src": ["'none'", "'unsafe-inline'"],
      "img-src": ["'none'", "data:"],
      "connect-src": ["'none'"],
      "form-action": ["'none'"],
      "base-uri": ["'none'"],
      "object-src": ["'none'"],
      "frame-src": ["'none'"],
      "child-src": ["'none'"],
      "worker-src": ["'none'"],
      "media-src": ["'none'", "data:"],
      "navigate-to": ["'none'"],
    };
    for (const directive of csp.split(";")) {
      const [name, ...sources] = directive.trim().toLowerCase().split(/\s+/).filter(Boolean);
      if (!name || !sourceAllowlist[name]) continue;
      if (!sources.length || sources.some((source) => !sourceAllowlist[name].includes(source))) {
        report("unrestricted_csp", `CSP ${name} contains an unapproved source expression.`);
      }
    }
  }
  return issues;
}
