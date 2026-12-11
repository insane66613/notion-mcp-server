import { describe, it, expect, beforeAll } from "vitest";
import { initOperations, operationNames, getOperation } from "../src/operations/index.js";

beforeAll(async () => {
  await initOperations();
});

describe("operations registry", () => {
  it("registers every operation including scoped page read, protected widgets, and advanced visuals (83 total)", () => {
    const names = operationNames();
    expect(names.length).toBe(83);
    expect(names).toContain("update_page");
    expect(names).toContain("ensure_dashboard_widget");
    expect(names).toContain("trash_page");
    expect(names).toContain("get_self");
  });

  it("has exactly the published operation names with unique, correctly wired definitions", () => {
    const expectedNames = [
      "create_page", "update_page", "set_page_title", "set_page_property",
      "set_page_properties", "archive_page", "trash_page", "restore_page",
      "search_pages", "get_page", "get_page_markdown", "get_page_section",
      "move_page", "update_page_markdown", "append_blocks", "get_block",
      "get_block_children", "query_meeting_notes", "update_block", "delete_block",
      "batch_mixed_blocks", "create_database", "query_database", "update_database",
      "delete_database", "list_data_sources", "get_data_source", "update_data_source",
      "delete_data_source", "list_data_source_templates", "list_views", "get_view",
      "query_view", "create_view", "ensure_dashboard_widget", "update_view",
      "delete_view", "list_comments", "add_page_comment", "add_discussion_comment",
      "get_comment", "update_comment", "delete_comment", "list_users",
      "get_user", "get_bot_user", "get_self", "upload_file",
      "upload_to_property", "list_file_uploads", "get_file_upload", "get_file_url",
      "apply_dashboard_manifest", "build_relation_graph", "compare_dashboard_layout", "create_callout",
      "create_column_layout", "create_equation", "create_html_block", "create_mermaid_diagram",
      "create_synced_block", "create_tab_container", "create_toggle_section", "ensure_html_block",
      "export_dashboard_layout", "get_html_block", "get_visual_component", "get_visual_refresh_status",
      "inspect_dashboard", "inspect_relations", "list_html_blocks", "list_visual_components",
      "plan_dashboard", "process_visual_refresh_event", "reconcile_dashboard", "refresh_html_block",
      "register_visual_dependency", "render_visual_component", "update_html_block", "update_tab",
      "validate_dashboard_manifest", "validate_html_block", "get_image",
    ];
    const names = operationNames();
    expect(names).toHaveLength(expectedNames.length);
    expect(new Set(names)).toEqual(new Set(expectedNames));
    for (const name of expectedNames) {
      expect(getOperation(name)).toMatchObject({
        name,
        handler: expect.any(Function),
        schema: expect.objectContaining({ safeParse: expect.any(Function) }),
        access: expect.stringMatching(/^(read|write)$/),
      });
    }
  });

  it("includes the view ops", () => {
    expect(getOperation("list_views")).toBeDefined();
    expect(getOperation("get_view")).toBeDefined();
    expect(getOperation("query_view")).toBeDefined();
    expect(getOperation("create_view")).toBeDefined();
    expect(getOperation("ensure_dashboard_widget")).toBeDefined();
    expect(getOperation("update_view")).toBeDefined();
    expect(getOperation("delete_view")).toBeDefined();
  });

  it("includes the file upload ops", () => {
    expect(getOperation("upload_file")).toBeDefined();
    expect(getOperation("upload_to_property")).toBeDefined();
    expect(getOperation("list_file_uploads")).toBeDefined();
    expect(getOperation("get_file_upload")).toBeDefined();
  });

  it("includes the data-source ops", () => {
    expect(getOperation("list_data_sources")).toBeDefined();
    expect(getOperation("get_data_source")).toBeDefined();
    expect(getOperation("update_data_source")).toBeDefined();
    expect(getOperation("delete_data_source")).toBeDefined();
  });

  it("includes move_page", () => {
    expect(getOperation("move_page")).toBeDefined();
  });

  it("includes the page markdown ops", () => {
    expect(getOperation("get_page_markdown")).toBeDefined();
    expect(getOperation("get_page_section")).toMatchObject({ access: "read", batchable: false });
    expect(getOperation("update_page_markdown")).toBeDefined();
  });

  it("includes the v2 gap-closure ops added on top of v1 capabilities", () => {
    expect(getOperation("get_block")).toBeDefined();
    expect(getOperation("set_page_properties")).toBeDefined();
  });

  it("get_block is batchable and exposes a single block_id field", () => {
    const def = getOperation("get_block")!;
    expect(def.batchable).toBe(true);
    expect(def.example).toMatchObject({ block_id: expect.any(String) });
  });

  it("set_page_properties is batchable and accepts a properties map", () => {
    const def = getOperation("set_page_properties")!;
    expect(def.batchable).toBe(true);
    expect(def.example).toMatchObject({
      page_id: expect.any(String),
      properties: expect.any(Object),
    });
  });

  it("includes the comment ops", () => {
    expect(getOperation("get_comment")).toBeDefined();
    expect(getOperation("update_comment")).toBeDefined();
    expect(getOperation("delete_comment")).toBeDefined();
  });
});
