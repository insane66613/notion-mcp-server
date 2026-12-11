import type { ZodType } from "zod";

export type OperationName =
  | "create_page"
  | "update_page"
  | "set_page_title"
  | "set_page_property"
  | "set_page_properties"
  | "archive_page"
  | "trash_page"
  | "restore_page"
  | "search_pages"
  | "get_page"
  | "get_page_markdown"
  | "get_page_section"
  | "move_page"
  | "update_page_markdown"
  | "append_blocks"
  | "get_block"
  | "get_block_children"
  | "query_meeting_notes"
  | "update_block"
  | "delete_block"
  | "batch_mixed_blocks"
  | "create_database"
  | "query_database"
  | "update_database"
  | "delete_database"
  | "list_data_sources"
  | "get_data_source"
  | "update_data_source"
  | "delete_data_source"
  | "list_data_source_templates"
  | "list_views"
  | "get_view"
  | "query_view"
  | "create_view"
  | "ensure_dashboard_widget"
  | "update_view"
  | "delete_view"
  | "list_comments"
  | "add_page_comment"
  | "add_discussion_comment"
  | "get_comment"
  | "update_comment"
  | "delete_comment"
  | "list_users"
  | "get_user"
  | "get_bot_user"
  | "get_self"
  | "upload_file"
  | "upload_to_property"
  | "list_file_uploads"
  | "get_file_upload"
  | "get_file_url"
  | "apply_dashboard_manifest"
  | "build_relation_graph"
  | "compare_dashboard_layout"
  | "create_callout"
  | "create_column_layout"
  | "create_equation"
  | "create_html_block"
  | "create_mermaid_diagram"
  | "create_synced_block"
  | "create_tab_container"
  | "create_toggle_section"
  | "ensure_html_block"
  | "export_dashboard_layout"
  | "get_html_block"
  | "get_visual_component"
  | "get_visual_refresh_status"
  | "inspect_dashboard"
  | "inspect_relations"
  | "list_html_blocks"
  | "list_visual_components"
  | "plan_dashboard"
  | "process_visual_refresh_event"
  | "reconcile_dashboard"
  | "refresh_html_block"
  | "register_visual_dependency"
  | "render_visual_component"
  | "update_html_block"
  | "update_tab"
  | "validate_dashboard_manifest"
  | "validate_html_block"
  | "get_image";

export type OperationAccess = "read" | "write";

export type OperationDomain =
  | "pages"
  | "blocks"
  | "databases"
  | "data_sources"
  | "comments"
  | "users"
  | "files"
  | "views"
  | "visuals";

export type OperationResult<T = unknown> =
  | { ok: true; data: T; warnings?: string[] }
  | { ok: false; error: OperationError };

export type OperationError = {
  details?: unknown;
  upload_state?: { phase: "create" | "send" | "complete"; outcome: "unknown" | "rejected"; file_upload_id?: string; part_number?: number };
  code: string;
  message: string;
  path?: (string | number)[];
  fix?: string;
  retryable?: boolean;
  retry_after?: string;
  send_state?: "not_sent" | "sent_outcome_unknown" | "response_received";
  http_status?: number;
  partly_applied?: boolean;
};

export type BatchItemResult<T = unknown> =
  | { index: number; ok: true; data: T; warnings?: string[] }
  | { index: number; ok: false; error: OperationError };

export type IdempotencyReceipt = {
  decision: "accepted" | "deduplicated";
  /** Present on a deduplicated retry; points back to the original accepted attempt. */
  replay_of?: "original";
};

export type BatchResult<T = unknown> = {
  ok: boolean;
  summary: { total: number; succeeded: number; failed: number };
  results: BatchItemResult<T>[];
  rolled_back?: number;
  /** Infrastructure rollback errors invalidate durable acceptance; all item outcomes remain visible. */
  fatal_error?: OperationError;
  /** Present only when a protected batch could not certify durable completion. */
  error?: OperationError;
  /** Per-item best-effort compensation, with a separate bounded rollback request budget. */
  rollback_outcomes?: Array<{ index: number; state: "rolled_back" | "not_started_budget" | "not_started_infrastructure" | "failed" | "outcome_unknown"; error?: OperationError }>;
  rollback_request?: { id: string; api_attempts: number; api_requests_reserved: number; api_request_limit: number; elapsed_ms: number; timeout_ms: number; budget_exhausted: boolean } | null;
  /** Protected forecast, hard-budget, or uncertainty stop. No blind replay of a previously sent item. */
  manual_resume?: {
    automatic_replay: false;
    not_started_indices: number[];
    not_started_sha256: string[];
    reconcile_before_resume_indices: number[];
    pre_send_failed_indices?: number[];
    instruction: string;
  };
  /** Additive metadata for a keyed batch; omitted for unkeyed batches. */
  idempotency_receipt?: IdempotencyReceipt;
  /** Non-fatal notes about the envelope, e.g. an unknown top-level field that was ignored. */
  warnings?: string[];
};

export type BatchEnvelope<T> = {
  items: T[];
  atomic?: boolean;
  idempotency_key?: string;
  /** Explicit same-key recovery, with durable safety checks and no uncertain-item replay. */
  resume_pending?: true;
};

export type RollbackFn = (createdData: unknown) => Promise<void>;

export type OperationDef<TParams = unknown, TResult = unknown> = {
  name: OperationName;
  description: string;
  schema: ZodType<TParams>;
  handler: (params: TParams) => Promise<OperationResult<TResult>>;
  batchable: boolean;
  /** Whether the operation mutates Notion state. `read` ops are side-effect free. */
  access: OperationAccess;
  /** The Notion resource family this operation belongs to. */
  domain: OperationDomain;
  /** Removes or hides content (trash/archive/delete). Defaults to false. */
  destructive?: boolean;
  /**
   * For an operation only some calls of which remove content: given one
   * parsed item, a sentence saying what it would remove, or null when it
   * removes nothing. Such a call is confirmed under NOTION_CONFIRM_DESTRUCTIVE
   * like a `destructive` operation. The operation stays out of the
   * `destructive` access group, which names whole operations, so its handler
   * refuses just the removing calls when that group is blocked.
   */
  destructiveWhen?: (item: Record<string, unknown>) => string | null;
  example: unknown;
  exampleBatch?: unknown;
  rollback?: RollbackFn;
};
