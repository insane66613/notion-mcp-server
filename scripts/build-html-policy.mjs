// Build-time bundling keeps production dependencies equal to the immutable
// NotionAwkoy runtime manifest. parse5 and entities are pinned development
// inputs and are embedded into the published HTML policy module.
import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const licenses = await Promise.all([
  ["parse5 (MIT)", resolve("node_modules/parse5/LICENSE")],
  ["entities (BSD-2-Clause)", resolve("node_modules/entities/LICENSE")],
].map(async ([label, path]) => label + "\n" + await readFile(path, "utf8")));

const licenseBanner = "/*\n" + licenses.join("\n\n---\n\n") + "\n*/";
await build({
  entryPoints: ["src/visuals/html-policy.ts"],
  outfile: "build/visuals/html-policy.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  legalComments: "inline",
  banner: { js: licenseBanner },
  logLevel: "warning",
});
