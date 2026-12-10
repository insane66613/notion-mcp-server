import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { initOperations, listOperations } from "../src/operations/index.js";

const read = (file: string) => readFileSync(new URL("../" + file, import.meta.url), "utf8");

describe("canonical registered operation and alias counts", () => {
  it("registers 81 canonical operations and two named aliases", async () => {
    await initOperations();
    const names = new Set(listOperations().map((op) => op.name));
    expect(names.size).toBe(83);
    expect(names.has("trash_page")).toBe(true);
    expect(names.has("get_self")).toBe(true);
    expect(names.size - 2).toBe(81);
  });

  it("advertises the scoped exception in operation metadata", async () => {
    await initOperations();
    const scoped = listOperations().find((op) => op.name === "get_page_section");
    expect(scoped?.access).toBe("read");
    expect(scoped?.batchable).toBe(false);
    expect(scoped?.description).toMatch(/uniquely named Markdown heading section/i);
  });

  it.each(["README.md", "docs/comparison.md", "docs/operations.md", "docs/faq.md"])(
    "%s documents canonical versus alias totals consistently",
    (path) => {
      expect(read(path)).toMatch(/83 registered operation names/i);
      expect(read(path)).toMatch(/81 canonical/i);
      expect(read(path)).toMatch(/2 aliases/i);
    },
  );
});
