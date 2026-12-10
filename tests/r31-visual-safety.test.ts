import { afterEach, describe, expect, it, vi } from "vitest";
import { bundleHtmlComponent, validateHtmlBundle } from "../src/visuals/html-bundler.js";
import { formatComponentCaption, parseComponentCaption } from "../src/operations/html-blocks.js";

afterEach(() => vi.useRealTimers());

describe("R31 visual reconciliation and script policy", () => {
  it("uses a stable semantic digest without mislabeling exact byte SHA-256", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T09:00:00Z"));
    const params = { component_id: "r31-kpi", html: "<p>Same content</p>", version: "1.0.0" };
    const first = bundleHtmlComponent(params);
    vi.setSystemTime(new Date("2026-12-08T09:01:00Z"));
    const second = bundleHtmlComponent(params);
    expect(first.metadata.content_sha256).toBe(second.metadata.content_sha256);
    expect(first.metadata.sha256).not.toBe(second.metadata.sha256);
    const parsed = parseComponentCaption(formatComponentCaption(first.metadata));
    expect(parsed?.content_sha256_prefix).toBe(first.metadata.content_sha256?.slice(0, 12));
  });
  it.each([
    "window.location.href = 'https://evil.example'",
    "document.location.replace('https://evil.example')",
    "globalThis['location'] = 'https://evil.example'",
    "location.assign('https://evil.example')",
    "history.pushState({}, '', 'https://evil.example')",
    "window.open('https://evil.example')",
  ])("blocks direct script navigation: %s", (js) => {
    const result = bundleHtmlComponent({ component_id: "r31-nav", html: "<p>Title</p>", js });
    expect(result.validation.valid).toBe(false);
    expect(result.validation.issues.map(issue => issue.code)).toContain("script_driven_navigation");
  });
  it("keeps a non-navigating generated bundle valid", () => {
    const html = bundleHtmlComponent({ component_id: "r31-clean", html: "<p>Title</p>" }).html;
    expect(validateHtmlBundle(html).valid).toBe(true);
  });
});
