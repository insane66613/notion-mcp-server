import { describe, it, expect, beforeAll } from "vitest";
import { initOperations, operationNames, getOperation } from "../src/operations/index.js";

beforeAll(async () => {
  await initOperations();
});

describe("operations registry", () => {
  it("registers every name in the OperationName union (85 total, upstream PRs + NotionNow visuals framework)", () => {
    const names = operationNames();
    expect(names.length).toBe(85);
    expect(names).toContain("get_page_section");
    expect(names).toContain("update_page");
    expect(names).toContain("get_database");
    expect(names).toContain("create_linked_database");
    expect(names).toContain("create_html_block");
    expect(names).toContain("create_tab_container");
    expect(names).toContain("render_visual_component");
    expect(names).toContain("apply_dashboard_manifest");
    expect(names).toContain("build_relation_graph");
    expect(names).toContain("process_visual_refresh_event");
    expect(names).toContain("ensure_dashboard_widget");
    expect(names).toContain("trash_page");
    expect(names).toContain("get_self");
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
