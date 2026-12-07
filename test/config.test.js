import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { applyProjectConfig } from "../lib/config.js";

describe("project configuration", () => {
  const dirs = [];
  function setup(content) {
    const root = mkdtempSync(join(tmpdir(), "review-config-"));
    dirs.push(root);
    if (content !== undefined) writeFileSync(join(root, ".agent-reviews.json"), content);
    return root;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("loads defaults for the current command and accepts a UTF-8 BOM", () => {
    const root = setup('\uFEFF{"ignoreAuthors":["Reviewer"],"expect":["build"]}');
    const list = { command: "list", ignoredAuthors: [], expect: [] };
    const wait = { ...list, command: "wait-checks" };
    applyProjectConfig(list, root);
    applyProjectConfig(wait, root);
    expect(list).toMatchObject({ ignoredAuthors: ["reviewer"], expect: [] });
    expect(wait).toMatchObject({ ignoredAuthors: ["reviewer"], expect: ["build"] });
  });

  it("preserves explicit command-line values and allows a missing config file", () => {
    const options = { command: "wait-checks", ignoredAuthors: ["bot"], expect: ["test"] };
    for (const root of [setup(undefined), setup('{"ignoreAuthors":["reviewer"],"expect":["build"]}')]) {
      applyProjectConfig(options, root);
      expect(options).toMatchObject({ ignoredAuthors: ["bot"], expect: ["test"] });
    }
  });

  it.each(["{", "null", "[]", '{"other":1}', '{"expect":"test"}', '{"ignoreAuthors":["-x"]}'])("rejects invalid settings %s", (content) => {
    expect(() => applyProjectConfig({ ignoredAuthors: [], expect: [] }, setup(content))).toThrow(".agent-reviews.json");
  });

  it("reads the Git root from a subdirectory and reports invalid settings before requesting a token", () => {
    const root = setup("{");
    execFileSync("git", ["init", "--quiet", root]);
    const cwd = join(root, "src");
    mkdirSync(cwd);
    const args = [resolve("bin/agent-reviews.js")];
    const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
    expect(result.status).toBe(5);
    expect(result.stderr).toContain("Invalid JSON");
    expect(result.stderr).toContain(".agent-reviews.json");
    expect(spawnSync(process.execPath, [...args, "--help"], { cwd }).status).toBe(0);
  });
});
