const fs = require("node:fs");
const path = require("node:path");
const { version } = require("../package.json");
const variants = require("./skill-variants.json");

const root = path.resolve(__dirname, "..");
const check = process.argv.includes("--check");

function update(file, content) {
  const current = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  if (current === content) return;
  if (check) {
    console.error(`${path.relative(root, file)} is out of date. Run npm run generate-skills.`);
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(file, content);
}

function syncVersion(relativePath, setVersion) {
  const file = path.join(root, relativePath);
  const current = JSON.parse(fs.readFileSync(file, "utf8"));
  setVersion(current);
  update(file, JSON.stringify(current, null, 2) + "\n");
}

const template = fs.readFileSync(path.join(__dirname, "skill-template.md"), "utf8").replace(/\r\n/g, "\n");
for (const [name, sections] of Object.entries(variants)) {
  const content = template
    .replace(/\{\{(\w+)\}\}/g, (token, key) => key === "version" ? token : sections[key].join("\n"))
    .replaceAll("{{version}}", version);
  update(path.join(root, "skills", name, "SKILL.md"), content);
}

syncVersion(".claude-plugin/plugin.json", (manifest) => { manifest.version = version; });
syncVersion("package-lock.json", (lock) => {
  lock.version = version;
  lock.packages[""].version = version;
});
