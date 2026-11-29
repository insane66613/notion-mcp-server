import { registerSharedSubSchemas } from "../schema/refs.js";

let initialized = false;

export async function initOperations(): Promise<void> {
  if (initialized) return;
  initialized = true;
  registerSharedSubSchemas();
  // Side-effect imports register every operation into the central registry.
  await Promise.all([
    import("./pages.js"),
    import("./blocks.js"),
    import("./layout.js"),
    import("./databases.js"),
    import("./data-sources.js"),
    import("./relations.js"),
    import("./views.js"),
    import("./comments.js"),
    import("./users.js"),
    import("./files.js"),
    import("./html-blocks.js"),
    import("./visual-components.js"),
    import("./dashboard-compiler.js"),
    import("./visual-refresh.js"),
  ]);
}

export { listOperations, getOperation, operationNames } from "./registry.js";
export type { OperationName, OperationDef, OperationResult, BatchResult } from "./types.js";
