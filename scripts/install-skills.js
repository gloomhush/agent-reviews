#!/usr/bin/env node

/**
 * Copies skills/ into .claude/skills/ so they're available locally
 * as slash commands during development.
 *
 * Patches `npx agent-reviews` to `node <repo>/bin/agent-reviews.js`
 * so the local dev version is used instead of the published npm package.
 *
 * Run: node scripts/install-skills.js
 */

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "skills");
const DEST = path.join(ROOT, ".claude", "skills");
const LOCAL_CLI = path.join(ROOT, "bin", "agent-reviews.js");

const SKILL_DIRS = ["resolve-reviews", "resolve-agent-reviews", "resolve-human-reviews"];

function patchSkill(content, cliPath) {
  // Forward slashes survive bash on Windows; quotes keep paths with spaces in one argument
  const command = `node "${cliPath.replace(/\\/g, "/").replace(/["$`]/g, "\\$&")}"`;

  // Patch all package runner references to use local CLI binary
  content = content.replace(/(?:npx|pnpm dlx|yarn dlx|bunx) agent-reviews(?:@[\w.+-]+)?/g, () => command);

  // Deduplicate allowed-tools after patching (all runners become the same)
  content = content.replace(
    /^(allowed-tools:).*$/m,
    () => `allowed-tools: Bash(${command} *) Bash(git config --global --get *) Bash(git add *) Bash(git commit -m *) Bash(git push)`
  );

  // Remove the package manager substitution note (irrelevant in local dev)
  return content.replace(
    /All commands below use [^\r\n]*\. If the project uses a different package manager[^\r\n]*\. Honor the user's package manager preference throughout\.\r?\n\r?\n/,
    ""
  );
}

function installSkills() {
  fs.mkdirSync(DEST, { recursive: true });

  for (const name of SKILL_DIRS) {
    const skillDest = path.join(DEST, name);
    fs.mkdirSync(skillDest, { recursive: true });

    const content = patchSkill(fs.readFileSync(path.join(SRC, name, "SKILL.md"), "utf8"), LOCAL_CLI);

    fs.writeFileSync(path.join(skillDest, "SKILL.md"), content);
    console.log(`Installed ${name} -> .claude/skills/${name}/ (patched for local dev)`);
  }
}

if (require.main === module) installSkills();

module.exports = { patchSkill };
