import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const { patchSkill } = require("../scripts/install-skills.js");

const skill = readFileSync("skills/resolve-reviews/SKILL.md", "utf8");
const cli = join(process.cwd(), "My Projects", "agent-reviews", "bin", "agent-reviews.js");
const command = `node "${cli.split("\\").join("/")}"`;

describe("patchSkill", () => {
  it("points every runner at the local CLI with a quoted forward-slash path", () => {
    const patched = patchSkill(skill, cli);
    expect(patched).not.toMatch(/(?:npx|pnpm dlx|yarn dlx|bunx) agent-reviews/);
    expect(patched).not.toContain("\\");
    expect(patched).toContain(`Run \`${command} --unanswered --expanded\``);
  });

  it("keeps allowed-tools to the local CLI and plain commits", () => {
    const allowed = patchSkill(skill, cli).match(/^allowed-tools:.*$/m)[0];
    expect(allowed).toBe(`allowed-tools: Bash(${command} *) Bash(git config --global --get *) Bash(git add *) Bash(git commit -m *) Bash(git push)`);
  });

  it("drops the package manager note from CRLF and LF files", () => {
    for (const text of [skill.replace(/\r\n/g, "\n"), skill.replace(/\r?\n/g, "\r\n")]) {
      expect(patchSkill(text, cli)).not.toContain("If the project uses a different package manager");
    }
  });
});

describe("skills", () => {
  it.each(["resolve-reviews", "resolve-agent-reviews", "resolve-human-reviews"])("%s pins every runner to the package version", (name) => {
    const { version } = require("../package.json");
    const content = readFileSync(`skills/${name}/SKILL.md`, "utf8");
    expect(content).toContain(`version: "${version}"`);
    expect(content).not.toMatch(/(?:npx|pnpm dlx|yarn dlx|bunx) agent-reviews(?!@)/);
    for (const [, pinned] of content.matchAll(/agent-reviews@([\w.-]+)/g)) expect(pinned).toBe(version);
    expect(content.match(/^allowed-tools:.*$/m)[0]).toContain("Bash(git commit -m *)");
  });
});

it("normalizes Windows paths with spaces independently of the host OS", () => {
  const path = "C:\\Projects with spaces\\agent-reviews\\bin\\agent-reviews.js";
  expect(patchSkill(skill, path)).toContain('node "C:/Projects with spaces/agent-reviews/bin/agent-reviews.js" --unanswered');
});
