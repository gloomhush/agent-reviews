const fs = require("node:fs");
const path = require("node:path");

const LOGIN = /^[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?(?:\[bot\])?$/i;

function applyProjectConfig(options, root) {
  const file = path.join(root, ".agent-reviews.json");
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  let config;
  try {
    config = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Invalid JSON in " + file);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(file + " must contain an object");
  }
  for (const [key, values] of Object.entries(config)) {
    if (key !== "ignoreAuthors" && key !== "expect") throw new Error("Unknown option in " + file + ": " + key);
    if (!Array.isArray(values) || !values.every((value) => typeof value === "string" && value.trim() && value === value.trim())) {
      throw new Error(key + " in " + file + " must be a list of non-empty strings");
    }
  }

  if (config.ignoreAuthors) {
    if (!config.ignoreAuthors.every((name) => LOGIN.test(name))) {
      throw new Error("ignoreAuthors in " + file + " must contain GitHub logins");
    }
    if (!options.ignoredAuthors.length) {
      options.ignoredAuthors = config.ignoreAuthors.map((name) => name.toLowerCase());
    }
  }
  if (config.expect && options.command === "wait-checks" && !options.expect.length) {
    options.expect = config.expect;
  }
}

module.exports = { applyProjectConfig, LOGIN };
