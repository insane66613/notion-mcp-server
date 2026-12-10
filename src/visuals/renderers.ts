import { bundleHtmlComponent, type HtmlComponentMetadata } from "./html-bundler.js";

export function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export interface RenderedVisualOutput {
  component_type: string;
  html: string;
  metadata: HtmlComponentMetadata;
  byte_size: number;
  sha256: string;
  valid: boolean;
  warnings: string[];
}

const SHARED_COMPONENT_CSS = `
.nn-title { font-size: 16px; font-weight: 600; margin: 0 0 2px 0; }
.nn-subtitle { font-size: 12px; color: var(--nn-muted); margin: 0 0 12px 0; }
.nn-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
.nn-card { background: var(--nn-surface); border: 1px solid var(--nn-border); border-radius: 10px; padding: 12px; }
.nn-kpi-val { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; }
.nn-kpi-lbl { font-size: 12px; color: var(--nn-muted); margin-bottom: 4px; }
.nn-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; border: 1px solid var(--nn-border); background: var(--nn-bg); }
.nn-pill.ok { color: var(--nn-ok); border-color: var(--nn-ok); }
.nn-pill.warn { color: var(--nn-warn); border-color: var(--nn-warn); }
.nn-pill.danger { color: var(--nn-danger); border-color: var(--nn-danger); }
.nn-pill.info { color: var(--nn-accent); border-color: var(--nn-accent); }
.nn-toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
.nn-input { padding: 5px 9px; border-radius: 6px; border: 1px solid var(--nn-border); background: var(--nn-bg); color: var(--nn-text); font-size: 12px; }
.nn-btn { cursor: pointer; padding: 5px 10px; border-radius: 6px; border: 1px solid var(--nn-border); background: var(--nn-surface); color: var(--nn-text); font-size: 12px; }
.nn-btn.active { border-color: var(--nn-accent); color: var(--nn-accent); font-weight: 600; }
.nn-table-wrap { overflow-x: auto; border: 1px solid var(--nn-border); border-radius: 8px; }
table.nn-table { width: 100%; border-collapse: collapse; font-size: 12px; }
table.nn-table th, table.nn-table td { padding: 7px 10px; border-bottom: 1px solid var(--nn-border); text-align: left; }
table.nn-table th { background: var(--nn-surface); cursor: pointer; user-select: none; font-weight: 600; position: sticky; top: 0; }
.nn-progress-track { height: 9px; border-radius: 999px; background: var(--nn-border); overflow: hidden; margin-top: 6px; }
.nn-progress-fill { height: 100%; background: var(--nn-accent); border-radius: 999px; }
svg.nn-svg { width: 100%; height: auto; display: block; background: var(--nn-surface); border: 1px solid var(--nn-border); border-radius: 10px; }
@media (max-width: 520px) { .nn-shell { padding: 10px; } .nn-kpi-val { font-size: 20px; } }
`;

function toneClass(status?: string): string {
  const s = (status ?? "").toLowerCase();
  if (/done|ok|pass|verified|complete|green|active|ready/.test(s)) return "ok";
  if (/hold|warn|pending|review|stale|amber|yellow/.test(s)) return "warn";
  if (/fail|block|error|critical|danger|red|missing/.test(s)) return "danger";
  return "info";
}

function wrapVisual(
  componentType: string,
  opts: {
    component_id?: string;
    version?: string;
    title?: string;
    subtitle?: string;
    source_ids?: string[];
    stale_after_seconds?: number;
    theme?: "auto" | "light" | "dark";
    data?: unknown;
  },
  bodyHtml: string,
  extraCss = "",
  extraJs = ""
): RenderedVisualOutput {
  const header = `${opts.title ? `<h2 class="nn-title">${esc(opts.title)}</h2>` : ""}${opts.subtitle ? `<p class="nn-subtitle">${esc(opts.subtitle)}</p>` : ""}`;
  const bundled = bundleHtmlComponent({
    component_id: opts.component_id ?? `visual-${componentType}`,
    version: opts.version ?? "1.0.0",
    title: opts.title ?? componentType,
    html: `${header}${bodyHtml}`,
    css: `${SHARED_COMPONENT_CSS}\n${extraCss}`,
    js: extraJs,
    data: opts.data,
    source_ids: opts.source_ids,
    stale_after_seconds: opts.stale_after_seconds,
    theme: opts.theme ?? "auto",
  });
  return {
    component_type: componentType,
    html: bundled.html,
    metadata: bundled.metadata,
    byte_size: bundled.metadata.size_bytes,
    sha256: bundled.metadata.sha256,
    valid: bundled.validation.valid,
    warnings: bundled.validation.issues.map((i) => `${i.code}: ${i.message}`),
  };
}

export function renderKpiCard(props: {
  cards: Array<{ label: string; value: string | number; delta?: string; status?: string; source_id?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  source_ids?: string[];
  stale_after_seconds?: number;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const cardsHtml = props.cards
    .map(
      (c) => `<div class="nn-card" data-source-id="${esc(c.source_id ?? "")}">
        <div class="nn-kpi-lbl">${esc(c.label)}</div>
        <div class="nn-kpi-val">${esc(c.value)}</div>
        ${c.delta || c.status ? `<div style="margin-top:6px"><span class="nn-pill ${toneClass(c.status)}">${esc(c.delta ?? c.status)}</span></div>` : ""}
      </div>`
    )
    .join("");
  return wrapVisual("kpi_card", props, `<div class="nn-grid">${cardsHtml}</div>`);
}

export function renderProgressIndicator(props: {
  items: Array<{ label: string; current: number; target: number; status?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  source_ids?: string[];
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const rows = props.items
    .map((item) => {
      const pct = item.target > 0 ? Math.min(100, Math.max(0, Math.round((item.current / item.target) * 100))) : 0;
      return `<div class="nn-card" style="margin-bottom:8px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <strong>${esc(item.label)}</strong>
          <span class="nn-pill ${toneClass(item.status)}">${pct}% (${esc(item.current)}/${esc(item.target)})</span>
        </div>
        <div class="nn-progress-track"><div class="nn-progress-fill" style="width:${pct}%"></div></div>
      </div>`;
    })
    .join("");
  return wrapVisual("progress_indicator", props, rows);
}

export function renderNavigationCards(props: {
  links: Array<{ title: string; description?: string; target_id?: string; badge?: string; url?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const cards = props.links
    .map((l) => {
      const href = l.url && /^https?:\/\//i.test(l.url) ? l.url : l.target_id ? `https://www.notion.so/${l.target_id.replace(/-/g, "")}` : "#";
      return `<a class="nn-card" href="${esc(href)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;color:inherit;display:block">
        <div style="display:flex;justify-content:space-between;gap:6px;align-items:center">
          <strong>${esc(l.title)}</strong>
          ${l.badge ? `<span class="nn-pill info">${esc(l.badge)}</span>` : ""}
        </div>
        ${l.description ? `<p style="margin:6px 0 0 0;font-size:12px;color:var(--nn-muted)">${esc(l.description)}</p>` : ""}
      </a>`;
    })
    .join("");
  return wrapVisual("navigation_card", props, `<div class="nn-grid">${cards}</div>`);
}

export function renderRelationshipGraph(props: {
  nodes: Array<{ id: string; label: string; group?: string; status?: string }>;
  edges: Array<{ source: string; target: string; label?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  source_ids?: string[];
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const w = 720;
  const h = 360;
  const cx = w / 2;
  const cy = h / 2;
  const r = Math.min(w, h) * 0.34;
  const pos = new Map<string, { x: number; y: number }>();
  props.nodes.forEach((n, idx) => {
    const angle = (2 * Math.PI * idx) / Math.max(1, props.nodes.length) - Math.PI / 2;
    pos.set(n.id, { x: Math.round(cx + r * Math.cos(angle)), y: Math.round(cy + r * Math.sin(angle)) });
  });
  const edgeSvg = props.edges
    .map((e) => {
      const a = pos.get(e.source);
      const b = pos.get(e.target);
      if (!a || !b) return "";
      const mx = Math.round((a.x + b.x) / 2);
      const my = Math.round((a.y + b.y) / 2);
      return `<g class="nn-edge" data-src="${esc(e.source)}" data-dst="${esc(e.target)}">
        <line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="var(--nn-muted)" stroke-width="1.5" stroke-opacity="0.6" />
        ${e.label ? `<text x="${mx}" y="${my - 4}" text-anchor="middle" fill="var(--nn-muted)" font-size="10">${esc(e.label)}</text>` : ""}
      </g>`;
    })
    .join("");
  const nodeSvg = props.nodes
    .map((n) => {
      const p = pos.get(n.id)!;
      return `<g class="nn-node" data-id="${esc(n.id)}" data-group="${esc(n.group ?? "")}" style="cursor:pointer">
        <circle cx="${p.x}" cy="${p.y}" r="22" fill="var(--nn-bg)" stroke="var(--nn-accent)" stroke-width="2" />
        <text x="${p.x}" y="${p.y + 34}" text-anchor="middle" fill="var(--nn-text)" font-size="11" font-weight="600">${esc(n.label)}</text>
        ${n.group ? `<text x="${p.x}" y="${p.y + 4}" text-anchor="middle" fill="var(--nn-muted)" font-size="9">${esc(n.group.slice(0, 6))}</text>` : ""}
      </g>`;
    })
    .join("");

  const html = `<div class="nn-toolbar">
    <input id="nn-graph-search" class="nn-input" type="search" placeholder="Filter nodes..." />
    <span id="nn-graph-info" class="nn-pill info">Nodes: ${props.nodes.length} • Edges: ${props.edges.length}</span>
  </div>
  <svg class="nn-svg" viewBox="0 0 ${w} ${h}">${edgeSvg}${nodeSvg}</svg>`;
  const js = `
  (function(){
    var inp = document.getElementById("nn-graph-search");
    var info = document.getElementById("nn-graph-info");
    if (!inp) return;
    inp.addEventListener("input", function(){
      var q = inp.value.trim().toLowerCase();
      document.querySelectorAll(".nn-node").forEach(function(el){
        var txt = (el.textContent || "").toLowerCase();
        el.style.opacity = !q || txt.indexOf(q) >= 0 ? "1" : "0.2";
      });
    });
    document.querySelectorAll(".nn-node").forEach(function(el){
      el.addEventListener("click", function(){
        if (info) info.textContent = "Selected: " + (el.getAttribute("data-id") || "");
      });
    });
  })();`;
  return wrapVisual("relationship_graph", { ...props, data: { nodes: props.nodes, edges: props.edges } }, html, "", js);
}

export function renderHierarchicalTree(props: {
  roots: Array<{ id: string; label: string; meta?: string; children?: Array<{ id: string; label: string; meta?: string }> }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const html = props.roots
    .map(
      (r) => `<details open class="nn-card" style="margin-bottom:8px">
        <summary style="cursor:pointer;font-weight:600">${esc(r.label)} ${r.meta ? `<span class="nn-pill">${esc(r.meta)}</span>` : ""}</summary>
        <ul style="margin:8px 0 0 18px;padding:0">
          ${(r.children ?? []).map((c) => `<li style="margin:4px 0">${esc(c.label)} ${c.meta ? `<span class="nn-pill info">${esc(c.meta)}</span>` : ""}</li>`).join("")}
        </ul>
      </details>`
    )
    .join("");
  return wrapVisual("hierarchical_tree", props, html);
}

export function renderChronology(props: {
  tracks: Array<{ track: string; events: Array<{ id?: string; date: string; title: string; summary?: string; status?: string }> }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  source_ids?: string[];
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const buttons = props.tracks
    .map((t) => `<button class="nn-btn nn-track-filter" data-track="${esc(t.track)}">${esc(t.track)} (${t.events.length})</button>`)
    .join("");
  const lanes = props.tracks
    .map(
      (t) => `<section class="nn-card nn-track-lane" data-track="${esc(t.track)}" style="margin-bottom:10px">
        <div style="font-weight:700;margin-bottom:8px">${esc(t.track)}</div>
        ${t.events
          .map(
            (ev) => `<div style="border-left:3px solid var(--nn-accent);padding-left:10px;margin:8px 0">
              <div style="font-size:11px;color:var(--nn-muted)">${esc(ev.date)} ${ev.status ? `<span class="nn-pill ${toneClass(ev.status)}">${esc(ev.status)}</span>` : ""}</div>
              <div style="font-weight:600">${esc(ev.title)}</div>
              ${ev.summary ? `<div style="font-size:12px;color:var(--nn-muted)">${esc(ev.summary)}</div>` : ""}
            </div>`
          )
          .join("")}
      </section>`
    )
    .join("");
  const js = `
  (function(){
    document.querySelectorAll(".nn-track-filter").forEach(function(btn){
      btn.addEventListener("click", function(){
        var tr = btn.getAttribute("data-track");
        var active = btn.classList.toggle("active");
        var any = document.querySelectorAll(".nn-track-filter.active").length > 0;
        document.querySelectorAll(".nn-track-lane").forEach(function(lane){
          if (!any) { lane.style.display = "block"; return; }
          var b = document.querySelector('.nn-track-filter[data-track="' + lane.getAttribute("data-track") + '"]');
          lane.style.display = b && b.classList.contains("active") ? "block" : "none";
        });
      });
    });
  })();`;
  return wrapVisual("multi_track_chronology", props, `<div class="nn-toolbar">${buttons}</div>${lanes}`, "", js);
}

export function renderGanttTimeline(props: {
  tasks: Array<{ label: string; start_pct: number; width_pct: number; progress_pct?: number; status?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const rows = props.tasks
    .map((t) => {
      const left = Math.max(0, Math.min(95, t.start_pct));
      const width = Math.max(4, Math.min(100 - left, t.width_pct));
      return `<div style="margin-bottom:8px">
        <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px">
          <span>${esc(t.label)}</span>
          ${t.status ? `<span class="nn-pill ${toneClass(t.status)}">${esc(t.status)}</span>` : ""}
        </div>
        <div style="position:relative;height:18px;background:var(--nn-surface);border:1px solid var(--nn-border);border-radius:6px">
          <div style="position:absolute;left:${left}%;width:${width}%;top:2px;bottom:2px;background:var(--nn-accent);border-radius:4px;opacity:0.85">
            ${t.progress_pct !== undefined ? `<div style="height:100%;width:${Math.min(100, Math.max(0, t.progress_pct))}%;background:var(--nn-ok);border-radius:4px"></div>` : ""}
          </div>
        </div>
      </div>`;
    })
    .join("");
  return wrapVisual("gantt_timeline", props, `<div class="nn-card">${rows}</div>`);
}

export function renderHeatmap(props: {
  rows: string[];
  columns: string[];
  values: number[][];
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const flatMax = Math.max(1, ...props.values.flat());
  const head = `<tr><th></th>${props.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>`;
  const body = props.rows
    .map((r, ri) => {
      const cells = props.columns
        .map((_, ci) => {
          const val = props.values[ri]?.[ci] ?? 0;
          const alpha = (0.12 + 0.78 * (val / flatMax)).toFixed(2);
          return `<td style="background:rgba(37,99,235,${alpha});text-align:center;font-weight:600">${esc(val)}</td>`;
        })
        .join("");
      return `<tr><th>${esc(r)}</th>${cells}</tr>`;
    })
    .join("");
  return wrapVisual("heatmap", props, `<div class="nn-table-wrap"><table class="nn-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`);
}

export function renderComparisonMatrix(props: {
  columns: string[];
  rows: Array<{ criterion: string; cells: Array<{ text: string; status?: string }> }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const head = `<tr><th>Criterion</th>${props.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>`;
  const body = props.rows
    .map(
      (r) => `<tr><td><strong>${esc(r.criterion)}</strong></td>${r.cells
        .map((c) => `<td><span class="nn-pill ${toneClass(c.status)}">${esc(c.text)}</span></td>`)
        .join("")}</tr>`
    )
    .join("");
  return wrapVisual("comparison_matrix", props, `<div class="nn-table-wrap"><table class="nn-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`);
}

export function renderAnalyticalTable(props: {
  columns: string[];
  rows: Array<Record<string, unknown>>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  source_ids?: string[];
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const head = `<tr>${props.columns.map((c, idx) => `<th data-col="${idx}">${esc(c)} ↕</th>`).join("")}</tr>`;
  const body = props.rows
    .map((row) => `<tr>${props.columns.map((c) => `<td>${esc(row[c] ?? "")}</td>`).join("")}</tr>`)
    .join("");
  const html = `<div class="nn-toolbar">
    <input id="nn-tbl-search" class="nn-input" type="search" placeholder="Search rows..." />
    <span id="nn-tbl-count" class="nn-pill info">${props.rows.length} rows</span>
  </div>
  <div class="nn-table-wrap"><table id="nn-tbl" class="nn-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
  const js = `
  (function(){
    var tbl = document.getElementById("nn-tbl");
    var inp = document.getElementById("nn-tbl-search");
    var cnt = document.getElementById("nn-tbl-count");
    if (!tbl) return;
    var tbody = tbl.querySelector("tbody");
    if (inp) {
      inp.addEventListener("input", function(){
        var q = inp.value.trim().toLowerCase();
        var shown = 0;
        tbody.querySelectorAll("tr").forEach(function(tr){
          var match = !q || (tr.textContent || "").toLowerCase().indexOf(q) >= 0;
          tr.style.display = match ? "" : "none";
          if (match) shown++;
        });
        if (cnt) cnt.textContent = shown + " rows";
      });
    }
    tbl.querySelectorAll("th").forEach(function(th){
      var asc = true;
      th.addEventListener("click", function(){
        var idx = Number(th.getAttribute("data-col"));
        var rows = Array.prototype.slice.call(tbody.querySelectorAll("tr"));
        rows.sort(function(a, b){
          var av = (a.children[idx] && a.children[idx].textContent) || "";
          var bv = (b.children[idx] && b.children[idx].textContent) || "";
          return asc ? av.localeCompare(bv, undefined, { numeric: true }) : bv.localeCompare(av, undefined, { numeric: true });
        });
        asc = !asc;
        rows.forEach(function(r){ tbody.appendChild(r); });
      });
    });
  })();`;
  return wrapVisual("analytical_table", { ...props, data: { columns: props.columns, rows: props.rows } }, html, "", js);
}

export function renderSankeyDiagram(props: {
  links: Array<{ source: string; target: string; value: number }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const sources = [...new Set(props.links.map((l) => l.source))];
  const targets = [...new Set(props.links.map((l) => l.target))];
  const h = Math.max(220, Math.max(sources.length, targets.length) * 56);
  const w = 680;
  const sPos = new Map(sources.map((s, i) => [s, ((i + 1) * h) / (sources.length + 1)]));
  const tPos = new Map(targets.map((t, i) => [t, ((i + 1) * h) / (targets.length + 1)]));
  const maxVal = Math.max(1, ...props.links.map((l) => l.value));
  const paths = props.links
    .map((l) => {
      const sy = sPos.get(l.source) ?? h / 2;
      const ty = tPos.get(l.target) ?? h / 2;
      const strokeW = Math.max(2, (l.value / maxVal) * 24);
      return `<path d="M 160 ${sy} C 340 ${sy}, 340 ${ty}, 520 ${ty}" fill="none" stroke="var(--nn-accent)" stroke-opacity="0.45" stroke-width="${strokeW.toFixed(1)}" />`;
    })
    .join("");
  const labels = [
    ...sources.map((s) => `<text x="148" y="${(sPos.get(s) ?? 0) + 4}" text-anchor="end" fill="var(--nn-text)" font-size="12" font-weight="600">${esc(s)}</text>`),
    ...targets.map((t) => `<text x="532" y="${(tPos.get(t) ?? 0) + 4}" text-anchor="start" fill="var(--nn-text)" font-size="12" font-weight="600">${esc(t)}</text>`),
  ].join("");
  return wrapVisual("sankey_diagram", props, `<svg class="nn-svg" viewBox="0 0 ${w} ${h}">${paths}${labels}</svg>`);
}

export function renderProcessFlow(props: {
  steps: Array<{ id: string; label: string; status?: string; detail?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const html = `<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center">${props.steps
    .map(
      (s, i) => `${i > 0 ? '<span style="font-size:18px;color:var(--nn-muted)">→</span>' : ""}<div class="nn-card" style="min-width:140px;flex:1">
        <div style="font-weight:600">${esc(s.label)}</div>
        ${s.status ? `<div style="margin-top:4px"><span class="nn-pill ${toneClass(s.status)}">${esc(s.status)}</span></div>` : ""}
        ${s.detail ? `<div style="font-size:11px;color:var(--nn-muted);margin-top:4px">${esc(s.detail)}</div>` : ""}
      </div>`
    )
    .join("")}</div>`;
  return wrapVisual("process_flow", props, html);
}

export function renderCalendarHeatmap(props: {
  days: Array<{ date: string; count: number; label?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const maxCount = Math.max(1, ...props.days.map((d) => d.count));
  const cells = props.days
    .map((d) => {
      const opacity = d.count === 0 ? 0.1 : (0.25 + 0.75 * (d.count / maxCount)).toFixed(2);
      return `<div title="${esc(d.date)}: ${esc(d.count)} ${esc(d.label ?? "")}" style="width:18px;height:18px;border-radius:4px;background:rgba(22,163,74,${opacity});border:1px solid var(--nn-border)"></div>`;
    })
    .join("");
  return wrapVisual("calendar_heatmap", props, `<div class="nn-card" style="display:flex;flex-wrap:wrap;gap:4px">${cells}</div>`);
}

export function renderTranscriptSpeakerView(props: {
  utterances: Array<{ speaker: string; timestamp: string; text: string; highlight?: boolean }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const speakers = [...new Set(props.utterances.map((u) => u.speaker))];
  const counts = Object.fromEntries(speakers.map((s) => [s, props.utterances.filter((u) => u.speaker === s).length]));
  const pills = speakers.map((s) => `<button class="nn-btn nn-spk-btn" data-speaker="${esc(s)}">${esc(s)} (${counts[s]})</button>`).join("");
  const rows = props.utterances
    .map(
      (u) => `<div class="nn-card nn-utt" data-speaker="${esc(u.speaker)}" style="margin-bottom:6px;${u.highlight ? "border-left:3px solid var(--nn-warn);" : ""}">
        <div style="font-size:11px;color:var(--nn-muted)"><strong>${esc(u.speaker)}</strong> • ${esc(u.timestamp)}</div>
        <div>${esc(u.text)}</div>
      </div>`
    )
    .join("");
  const js = `
  (function(){
    document.querySelectorAll(".nn-spk-btn").forEach(function(btn){
      btn.addEventListener("click", function(){
        var active = btn.classList.toggle("active");
        var chosen = [];
        document.querySelectorAll(".nn-spk-btn.active").forEach(function(b){ chosen.push(b.getAttribute("data-speaker")); });
        document.querySelectorAll(".nn-utt").forEach(function(el){
          el.style.display = chosen.length === 0 || chosen.indexOf(el.getAttribute("data-speaker")) >= 0 ? "block" : "none";
        });
      });
    });
  })();`;
  return wrapVisual("transcript_speaker_view", props, `<div class="nn-toolbar">${pills}</div>${rows}`, "", js);
}

export function renderAudioWaveform(props: {
  peaks: number[];
  duration_seconds: number;
  markers?: Array<{ time_seconds: number; label: string; speaker?: string }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const w = 700;
  const h = 140;
  const bars = props.peaks
    .map((p, i) => {
      const x = Math.round((i / Math.max(1, props.peaks.length)) * w);
      const barW = Math.max(2, Math.floor(w / Math.max(1, props.peaks.length)) - 1);
      const bh = Math.max(4, Math.round(Math.min(1, Math.max(0, p)) * (h - 32)));
      const y = Math.round((h - bh) / 2);
      return `<rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="1" fill="var(--nn-accent)" opacity="0.82" />`;
    })
    .join("");
  const markerTags = (props.markers ?? [])
    .map((m) => `<button class="nn-btn nn-cue-btn" data-sec="${esc(m.time_seconds)}">${esc(m.time_seconds)}s • ${esc(m.label)}</button>`)
    .join("");
  const html = `<svg class="nn-svg" viewBox="0 0 ${w} ${h}">${bars}</svg>
  <div class="nn-toolbar" style="margin-top:8px"><span id="nn-wave-pos" class="nn-pill info">Duration: ${esc(props.duration_seconds)}s</span>${markerTags}</div>`;
  const js = `
  (function(){
    var pos = document.getElementById("nn-wave-pos");
    document.querySelectorAll(".nn-cue-btn").forEach(function(btn){
      btn.addEventListener("click", function(){
        if (pos) pos.textContent = "Cue @ " + btn.getAttribute("data-sec") + "s — " + btn.textContent;
      });
    });
  })();`;
  return wrapVisual("audio_waveform", props, html, "", js);
}

export function renderGeographicMap(props: {
  points: Array<{ label: string; lat: number; lon: number; category?: string; count?: number }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const w = 640;
  const h = 320;
  const pins = props.points
    .map((pt) => {
      const x = Math.round(((pt.lon + 180) / 360) * w);
      const y = Math.round(((90 - pt.lat) / 180) * h);
      return `<g><circle cx="${x}" cy="${y}" r="6" fill="var(--nn-accent)" stroke="var(--nn-bg)" stroke-width="1.5" />
        <text x="${x + 9}" y="${y + 4}" fill="var(--nn-text)" font-size="11">${esc(pt.label)}${pt.count !== undefined ? ` (${pt.count})` : ""}</text></g>`;
    })
    .join("");
  return wrapVisual("geographic_map", props, `<svg class="nn-svg" viewBox="0 0 ${w} ${h}"><rect x="0" y="0" width="${w}" height="${h}" fill="none" />${pins}</svg>`);
}

export function renderStatusBadgePanel(props: {
  indicators: Array<{ label: string; status: string; detail?: string; provenance_id?: string; truncated_or_missing?: boolean }>;
  title?: string;
  subtitle?: string;
  component_id?: string;
  source_ids?: string[];
  stale_after_seconds?: number;
  theme?: "auto" | "light" | "dark";
}): RenderedVisualOutput {
  const cards = props.indicators
    .map(
      (ind) => `<div class="nn-card">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong>${esc(ind.label)}</strong>
          <span class="nn-pill ${toneClass(ind.status)}">${esc(ind.status)}</span>
        </div>
        ${ind.detail ? `<p style="margin:6px 0 0 0;font-size:12px;color:var(--nn-muted)">${esc(ind.detail)}</p>` : ""}
        ${ind.provenance_id ? `<div style="margin-top:6px;font-size:11px;color:var(--nn-muted)">Source: ${esc(ind.provenance_id)}</div>` : ""}
        ${ind.truncated_or_missing ? `<div style="margin-top:4px"><span class="nn-pill warn">Incomplete/Missing Data Flagged</span></div>` : ""}
      </div>`
    )
    .join("");
  return wrapVisual("status_badge_panel", props, `<div class="nn-grid">${cards}</div>`);
}
