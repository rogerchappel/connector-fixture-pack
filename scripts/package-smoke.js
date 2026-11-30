import { execFileSync } from "node:child_process";

const output = execFileSync("npm", ["run", "package:contents", "--silent"], {
  encoding: "utf8"
});
const [pack] = JSON.parse(output);
const files = new Set(pack.files.map((file) => file.path));

const required = [
  "bin/connector-fixture-pack.js",
  "scripts/package-smoke.js",
  "src/index.js",
  "schemas/bundle.schema.json",
  "schemas/request.schema.json",
  "schemas/response.schema.json",
  "schemas/approval.schema.json",
  "schemas/redaction.schema.json",
  "fixtures/crm-basic/bundle.json",
  "SKILL.md",
  "README.md",
  "LICENSE",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "CHANGELOG.md"
];

const missing = required.filter((file) => !files.has(file));
if (missing.length) {
  console.error(`Package smoke failed; missing files:\n${missing.join("\n")}`);
  process.exit(1);
}

console.log(`package smoke ok: ${pack.filename} includes ${pack.files.length} files`);
