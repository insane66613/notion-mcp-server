import { z } from "zod";
import {
  renderAnalyticalTable,
  renderAudioWaveform,
  renderCalendarHeatmap,
  renderChronology,
  renderComparisonMatrix,
  renderGanttTimeline,
  renderGeographicMap,
  renderHeatmap,
  renderHierarchicalTree,
  renderKpiCard,
  renderNavigationCards,
  renderProcessFlow,
  renderProgressIndicator,
  renderRelationshipGraph,
  renderSankeyDiagram,
  renderStatusBadgePanel,
  renderTranscriptSpeakerView,
  type RenderedVisualOutput,
} from "./renderers.js";

export interface VisualComponentDef {
  id: string;
  name: string;
  category: "metrics" | "navigation" | "relations" | "chronology" | "analytics" | "audio_transcript" | "status";
  description: string;
  sandbox_safe: boolean;
  example_props: Record<string, unknown>;
}

export const VISUAL_COMPONENT_CATALOG: readonly VisualComponentDef[] = [
  { id: "kpi_card", name: "KPI Card Grid", category: "metrics", description: "Self-contained KPI metric cards with deltas, targets, and source attribution.", sandbox_safe: true, example_props: { title: "KPIs", cards: [{ label: "Open Tasks", value: 12, status: "active" }] } },
  { id: "progress_indicator", name: "Progress Indicator", category: "metrics", description: "Milestone progress bars comparing current vs target completion.", sandbox_safe: true, example_props: { items: [{ label: "Discovery", current: 3, target: 4, status: "ok" }] } },
  { id: "navigation_card", name: "Navigation Card Grid", category: "navigation", description: "Quick-jump navigation tiles linking Notion pages and data sources.", sandbox_safe: true, example_props: { links: [{ title: "Chronology", target_id: "3ab5030f-c6e5-801e-b170-cd93167dd607", badge: "Primary" }] } },
  { id: "relationship_graph", name: "Interactive Relationship Graph", category: "relations", description: "Interactive node/edge explorer with filter search and selection readout.", sandbox_safe: true, example_props: { nodes: [{ id: "n1", label: "Filing A" }], edges: [] } },
  { id: "hierarchical_tree", name: "Hierarchical Tree", category: "relations", description: "Collapsible tree outline preserving parent-child record provenance.", sandbox_safe: true, example_props: { roots: [{ id: "r1", label: "Parent", children: [] }] } },
  { id: "multi_track_chronology", name: "Multi-Track Chronology", category: "chronology", description: "Filterable multi-swimlane legal or project event chronology.", sandbox_safe: true, example_props: { tracks: [{ track: "Filings", events: [{ date: "2026-01-15", title: "Petition Filed" }] }] } },
  { id: "gantt_timeline", name: "Gantt Timeline", category: "chronology", description: "Horizontal schedule span bars with completion overlays.", sandbox_safe: true, example_props: { tasks: [{ label: "Phase 1", start_pct: 0, width_pct: 40, progress_pct: 50 }] } },
  { id: "heatmap", name: "2D Matrix Heatmap", category: "analytics", description: "Intensity matrix comparing categories across two dimensions.", sandbox_safe: true, example_props: { rows: ["R1"], columns: ["C1"], values: [[3]] } },
  { id: "comparison_matrix", name: "Comparison Matrix", category: "analytics", description: "Side-by-side criterion alignment and conflict matrix.", sandbox_safe: true, example_props: { columns: ["Option A", "Option B"], rows: [{ criterion: "Coverage", cells: [{ text: "Full", status: "ok" }, { text: "Partial", status: "warn" }] }] } },
  { id: "evidence_explorer", name: "Evidence Relationship Explorer", category: "relations", description: "Domain preset on top of relationship_graph with verification status and exhibit metadata.", sandbox_safe: true, example_props: { nodes: [{ id: "ev1", label: "Exhibit 1", group: "Exhibit" }], edges: [] } },
  { id: "analytical_table", name: "Interactive Analytical Table", category: "analytics", description: "Client-side searchable and column-sortable responsive table.", sandbox_safe: true, example_props: { columns: ["Item", "Status"], rows: [{ Item: "Filing", Status: "Verified" }] } },
  { id: "sankey_diagram", name: "Sankey Flow Diagram", category: "analytics", description: "Pure SVG flow diagram showing weighted volume transitions.", sandbox_safe: true, example_props: { links: [{ source: "Intake", target: "Verified", value: 8 }] } },
  { id: "process_flow", name: "Process Flow Diagram", category: "chronology", description: "Step-by-step workflow card sequence with gate states.", sandbox_safe: true, example_props: { steps: [{ id: "s1", label: "Stage", status: "ok" }] } },
  { id: "calendar_heatmap", name: "Calendar Heatmap", category: "chronology", description: "Daily activity/filing cadence heatmap blocks.", sandbox_safe: true, example_props: { days: [{ date: "2026-11-01", count: 2 }] } },
  { id: "transcript_speaker_view", name: "Transcript Speaker Visualization", category: "audio_transcript", description: "Speaker-filterable utterance viewer with highlight markers.", sandbox_safe: true, example_props: { utterances: [{ speaker: "Counsel", timestamp: "00:12", text: "Exhibit A..." }] } },
  { id: "audio_waveform", name: "Audio Waveform Navigation", category: "audio_transcript", description: "Precomputed SVG waveform peaks with clickable cue markers (no external audio CORS).", sandbox_safe: true, example_props: { peaks: [0.2, 0.8, 0.4], duration_seconds: 120, markers: [{ time_seconds: 30, label: "Objection" }] } },
  { id: "filterable_summary", name: "Filterable Visual Summary", category: "analytics", description: "Facet-filterable analytical cards over summary metrics.", sandbox_safe: true, example_props: { columns: ["Category", "Summary", "Status"], rows: [{ Category: "Filings", Summary: "3 verified", Status: "ok" }] } },
  { id: "geographic_map", name: "Geographic Visualization", category: "analytics", description: "Self-contained coordinate scatter/region SVG visualization without external map tiles.", sandbox_safe: true, example_props: { points: [{ label: "Stearns County", lat: 45.55, lon: -94.61, count: 4 }] } },
  { id: "status_badge_panel", name: "Status & Verification Panel", category: "status", description: "Authoritative governance/HOLD/completeness badge panel with provenance IDs.", sandbox_safe: true, example_props: { indicators: [{ label: "Paternity Filings", status: "HOLD", detail: "Staging fixture only" }] } },
];

export const VISUAL_COMPONENT_IDS = VISUAL_COMPONENT_CATALOG.map((c) => c.id);

export const RenderVisualPropsSchema = z.looseObject({
  title: z.string().optional(),
  subtitle: z.string().optional(),
  component_id: z.string().optional(),
  version: z.string().optional(),
  source_ids: z.array(z.string()).optional(),
  stale_after_seconds: z.number().int().min(1).optional(),
  theme: z.enum(["auto", "light", "dark"]).optional(),
});

export function listVisualComponents(category?: string): readonly VisualComponentDef[] {
  if (!category) return VISUAL_COMPONENT_CATALOG;
  return VISUAL_COMPONENT_CATALOG.filter((c) => c.category === category);
}

export function getVisualComponent(id: string): VisualComponentDef | undefined {
  return VISUAL_COMPONENT_CATALOG.find((c) => c.id === id);
}

export function renderVisualComponent(
  componentType: string,
  props: Record<string, unknown>
): RenderedVisualOutput {
  const p = props as any;
  switch (componentType) {
    case "kpi_card":
      return renderKpiCard(p);
    case "progress_indicator":
      return renderProgressIndicator(p);
    case "navigation_card":
      return renderNavigationCards(p);
    case "relationship_graph":
    case "evidence_explorer":
      return renderRelationshipGraph(p);
    case "hierarchical_tree":
      return renderHierarchicalTree(p);
    case "multi_track_chronology":
      return renderChronology(p);
    case "gantt_timeline":
      return renderGanttTimeline(p);
    case "heatmap":
      return renderHeatmap(p);
    case "comparison_matrix":
      return renderComparisonMatrix(p);
    case "analytical_table":
    case "filterable_summary":
      return renderAnalyticalTable(p);
    case "sankey_diagram":
      return renderSankeyDiagram(p);
    case "process_flow":
      return renderProcessFlow(p);
    case "calendar_heatmap":
      return renderCalendarHeatmap(p);
    case "transcript_speaker_view":
      return renderTranscriptSpeakerView(p);
    case "audio_waveform":
      return renderAudioWaveform(p);
    case "geographic_map":
      return renderGeographicMap(p);
    case "status_badge_panel":
      return renderStatusBadgePanel(p);
    default:
      throw new Error(`Unknown visual component type: ${componentType}`);
  }
}
