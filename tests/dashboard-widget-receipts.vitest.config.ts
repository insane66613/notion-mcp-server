// Dedicated focused test configuration; optional existing dependency entry
// and temporary cache path avoid changes to the source worktree's package files.
const entry = process.env.WIDGET_RECEIPT_VITEST_ENTRY;
const cacheDir = process.env.WIDGET_RECEIPT_TEST_CACHE;
export default {
  ...(cacheDir ? { cacheDir } : {}),
  test: { include: ["tests/dashboard-widget-receipts.test.ts"], environment: "node", globals: false, cache: false },
  ...(entry ? { resolve: { alias: { vitest: entry } } } : {}),
};
