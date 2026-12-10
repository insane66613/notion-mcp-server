/** Protected launcher always supplies the exact owner-pinned JSON ledger path. */
export function protectedRuntimeEnabled(): boolean {
  return !!process.env.NOTION_MCP_IDEMPOTENCY_STATE_PATH?.trim();
}
