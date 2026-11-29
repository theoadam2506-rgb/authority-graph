/**
 * The declarations reachable from the public entry point (src/sdk/index.ts) mention nothing of the single-snapshot prototype. The test emits the declarations
 * in memory, follows the imports starting from index.d.ts (the only entry of the package's `exports`), and looks for the prototype's names in what it reaches.
 */
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("public type surface", () => {
  it("nothing reachable from index.d.ts mentions the single-snapshot prototype or its hooks", () => {
    const configPath = join(ROOT, "tsconfig.sdk.json");
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
    const program = ts.createProgram({ rootNames: [join(ROOT, "src/sdk/index.ts")], options: { ...parsed.options, declaration: true, emitDeclarationOnly: true, noEmit: false, outDir: "/virtual" } });
    const declarations = new Map<string, string>();
    program.emit(undefined, (fileName, text) => { if (fileName.endsWith(".d.ts")) declarations.set(normalize(fileName), text); });
    const index = [...declarations.keys()].find((f) => f.endsWith(join("sdk", "index.d.ts")));
    expect(index, "index.d.ts was emitted").toBeDefined();
    const seen = new Set<string>();
    const queue = [index!];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const text = declarations.get(file) ?? "";
      for (const m of text.matchAll(/from\s+["'](\.[^"']+?)(?:\.js)?["']/g)) queue.push(normalize(resolve(dirname(file), `${m[1]}.d.ts`)));
    }
    expect(seen.size).toBeGreaterThan(3);
    const offenders = [...seen].filter((f) => /singleSnapshot|SingleSnapshot|observeSingleSnapshot|sdk\/internal/.test(declarations.get(f) ?? ""));
    expect(offenders, `declarations that mention the prototype: ${offenders.join(", ")}`).toEqual([]);
    const backend = [...seen].find((f) => f.endsWith(join("sdk", "backend.d.ts")));
    expect(declarations.get(backend!)).toMatch(/interface BackendParts/);
    expect(declarations.get(backend!)).not.toMatch(/singleSnapshot/);
  });
});
