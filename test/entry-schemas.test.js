import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

function schemaErrors(schema, value) {
  const validator = new Ajv2020({ allErrors: true, strict: true });
  const validate = validator.compile(schema);
  return validate(value) ? [] : validate.errors.map(({ instancePath, keyword, params }) => {
    if (keyword === "required") return `missing ${params.missingProperty}`;
    if (keyword === "type") return `${instancePath.slice(1)} must be ${params.type}`;
    if (keyword === "pattern") return `${instancePath.slice(1)} must match ${params.pattern}`;
    return `${instancePath || "/"} ${keyword}`;
  });
}

test("malformed schemas are rejected by the standards-compliant compiler", () => {
  for (const schema of [null, { type: "object", required: null }, { type: "object", properties: [] }, { type: "object", properties: { name: null } }]) {
    assert.throws(() => schemaErrors(schema, {}));
  }
  assert.deepEqual(schemaErrors({ type: "object" }, {}), []);
  assert.notDeepEqual(schemaErrors({ type: "object" }, null), []);
});

test("published approval schema accepts fixtures and rejects malformed fields", async () => {
  const schema = await readJson("schemas/approval.schema.json");
  const approvals = await readJson("fixtures/crm-basic/approvals.json");

  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(schemaErrors(schema, approvals[0]), []);
  assert.deepEqual(schemaErrors(schema, { requestId: "request-1", prompt: "Approve?", required: true }), ["missing id"]);
  assert.deepEqual(schemaErrors(schema, { id: "approval-1", requestId: "request-1", prompt: "Approve?", required: "yes" }), ["required must be boolean"]);
  assert.deepEqual(schemaErrors(schema, { id: " ", requestId: "request-1", prompt: "Approve?", required: true }), ["id must match \\S"]);
});

test("published redaction schema accepts fixtures and rejects malformed fields", async () => {
  const schema = await readJson("schemas/redaction.schema.json");
  const redactions = await readJson("fixtures/crm-basic/redactions.json");

  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  assert.deepEqual(schemaErrors(schema, redactions[0]), []);
  assert.deepEqual(schemaErrors(schema, { path: "$.requests[0]" }), ["missing reason"]);
  assert.deepEqual(schemaErrors(schema, { path: 1, reason: "Fixture value" }), ["path must be string"]);
  assert.deepEqual(schemaErrors(schema, { path: "$.requests[0]", reason: " " }), ["reason must match \\S"]);
});


test("every published schema rejects entries missing each required field", async () => {
  const cases = [
    ["approval", { id: "a", requestId: "r", prompt: "Approve?", required: true }],
    ["bundle", { name: "bundle", version: "1", connectors: ["crm"] }],
    ["redaction", { path: "$.value", reason: "fixture" }],
    ["request", { id: "r", connector: "crm", operation: "read", method: "GET", path: "/", body: {} }],
    ["response", { id: "s", requestId: "r", status: "mocked", body: {} }],
  ];

  for (const [name, validEntry] of cases) {
    const schema = await readJson(`schemas/${name}.schema.json`);
    assert.deepEqual(schemaErrors(schema, validEntry), [], `${name} valid entry`);
    for (const field of schema.required) {
      const invalidEntry = { ...validEntry };
      delete invalidEntry[field];
      assert.deepEqual(schemaErrors(schema, invalidEntry), [`missing ${field}`], `${name} missing ${field}`);
    }
  }
});

test("published schema constraints are enforced recursively", async () => {
  const bundle = await readJson("schemas/bundle.schema.json");
  const response = await readJson("schemas/response.schema.json");
  assert.notDeepEqual(schemaErrors(bundle, { name: "x", version: "1", connectors: [] }), []);
  assert.notDeepEqual(schemaErrors(bundle, { name: "x", version: "1", connectors: [""] }), []);
  assert.notDeepEqual(schemaErrors(bundle, { name: "x", version: "1", connectors: ["crm"], extra: true }), []);
  assert.notDeepEqual(schemaErrors(response, { id: "s", requestId: "r", status: "unknown", body: {} }), []);
});
