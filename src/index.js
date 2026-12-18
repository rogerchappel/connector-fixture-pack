import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const REQUIRED_FILES = [
  "bundle.json",
  "requests.json",
  "responses.json",
  "approvals.json",
  "redactions.json"
];

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /ghp_[A-Za-z0-9_]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /xox[baprs]-[A-Za-z0-9-]{20,}/,
  /Bearer\s+[A-Za-z0-9._-]{20,}/i,
  /AKIA[0-9A-Z]{16}/
];

const SENSITIVE_FIELD_NAMES = /(?:api[_-]?key|access[_-]?token|auth(?:orization)?|client[_-]?secret|password|passwd|private[_-]?key|refresh[_-]?token|secret|token)/i;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);
const RESPONSE_STATUSES = new Set(["dry_run", "mocked", "blocked"]);

export async function initBundle(directory, options = {}) {
  const name = options.name ?? path.basename(directory);
  const files = sampleBundle(name);

  const conflicts = [];
  for (const file of Object.keys(files)) {
    try {
      await access(path.join(directory, file));
      conflicts.push(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  if (conflicts.length > 0) {
    throw new Error(`Cannot initialize bundle: existing required file(s): ${conflicts.join(", ")}.`);
  }

  await mkdir(directory, { recursive: true });
  const created = [];
  try {
    for (const [file, content] of Object.entries(files)) {
      const fullPath = path.join(directory, file);
      if (options.writeFile) {
        await options.writeFile(fullPath, `${JSON.stringify(content, null, 2)}\n`, { flag: "wx" });
      } else {
        await writeJson(fullPath, content, { flag: "wx" });
      }
      created.push(fullPath);
    }
  } catch (error) {
    await Promise.all(created.map((fullPath) => rm(fullPath, { force: true })));
    throw error;
  }

  return {
    directory,
    files: Object.keys(files)
  };
}

export async function lintBundle(directory) {
  const findings = [];
  const bundle = {};

  for (const file of REQUIRED_FILES) {
    const fullPath = path.join(directory, file);
    try {
      bundle[file] = await readJson(fullPath);
    } catch (error) {
      findings.push(finding("error", file, `Missing or invalid JSON: ${error.message}`));
    }
  }

  if (findings.some((item) => item.severity === "error")) {
    return result(directory, bundle, findings);
  }

  validateBundleMetadata(bundle["bundle.json"], findings);
  validateEntries("requests.json", bundle["requests.json"], findings, ["id", "connector", "operation", "method", "path", "body"]);
  validateRequestShape(bundle["requests.json"], findings);
  validateRequestConnectors(bundle["bundle.json"], bundle["requests.json"], findings);
  validateEntries("responses.json", bundle["responses.json"], findings, ["id", "requestId", "status", "body"]);
  validateResponseShape(bundle["responses.json"], findings);
  validateEntries("approvals.json", bundle["approvals.json"], findings, ["id", "requestId", "prompt", "required"]);
  validateApprovalShape(bundle["approvals.json"], findings);
  validateRequestReferences(bundle["requests.json"], bundle["responses.json"], "responses.json", findings);
  validateRequestReferences(bundle["requests.json"], bundle["approvals.json"], "approvals.json", findings);
  validateApprovalRequirements(bundle["requests.json"], bundle["approvals.json"], findings);
  validateRedactions(bundle["redactions.json"], bundle, findings);
  scanSensitiveFields(bundle, findings);
  scanSecretLikeValues(bundle, findings);

  return result(directory, bundle, findings);
}

export async function renderSarif(report) {
  const ruleId = (item) => item.file === "bundle" ? "secret-like-value" : `fixture-${item.file.replace(/\.json$/, "")}`;
  return {
    version: "2.1.0",
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    runs: [{
      tool: { driver: { name: "connector-fixture-pack", rules: [...new Map(report.findings.map((item) => [ruleId(item), { id: ruleId(item), shortDescription: { text: ruleId(item).replaceAll("-", " ") } }])).values()] } },
      results: report.findings.map((item) => ({
        ruleId: ruleId(item),
        level: item.severity === "error" ? "error" : "warning",
        message: { text: item.message },
        locations: [{ physicalLocation: { artifactLocation: { uri: item.file }, region: { startLine: 1 } } }]
      }))
    }]
  };
}

export async function renderReviewPack(directory) {
  const report = await lintBundle(directory);
  const metadata = isObject(report.bundle["bundle.json"])
    ? report.bundle["bundle.json"]
    : {};
  const requests = Array.isArray(report.bundle["requests.json"])
    ? report.bundle["requests.json"]
    : [];
  const approvals = Array.isArray(report.bundle["approvals.json"])
    ? report.bundle["approvals.json"]
    : [];
  const connectors = Array.isArray(metadata.connectors)
    ? metadata.connectors.filter(isNonEmptyString)
    : [];

  const lines = [
    `# Connector Fixture Review: ${markdownText(isNonEmptyString(metadata.name) ? metadata.name : path.basename(directory))}`,
    "",
    `- Version: ${markdownText(isNonEmptyString(metadata.version) ? metadata.version : "unknown")}`,
    `- Connectors: ${connectors.map(markdownText).join(", ") || "none"}`,
    `- Lint status: ${report.ok ? "pass" : "fail"}`,
    "",
    "## Requests",
    ""
  ];

  for (const request of requests) {
    if (!isObject(request)) continue;
    lines.push(`- ${markdownCode(displayString(request.id))} ${markdownText(displayString(request.method))} ${markdownText(displayString(request.path))} (${markdownText(displayString(request.connector))}:${markdownText(displayString(request.operation))})`);
  }

  lines.push("", "## Approval Prompts", "");
  for (const approval of approvals) {
    if (!isObject(approval)) continue;
    lines.push(`- ${markdownCode(displayString(approval.id))} for ${markdownCode(displayString(approval.requestId))}: ${markdownText(displayString(approval.prompt))}`);
  }

  lines.push("", "## Findings", "");
  if (report.findings.length === 0) {
    lines.push("- No findings.");
  } else {
    for (const item of report.findings) {
      lines.push(`- ${markdownText(item.severity.toUpperCase())} ${markdownText(item.file)}: ${markdownText(item.message)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function sampleBundle(name = "sample-connector-fixture") {
  return {
    "bundle.json": {
      name,
      version: "0.1.0",
      description: "Synthetic connector fixture bundle for local agent-skill tests.",
      connectors: ["crm"],
      generatedBy: "connector-fixture-pack"
    },
    "requests.json": [
      {
        id: "crm-create-note",
        connector: "crm",
        operation: "create_note",
        method: "POST",
        path: "/v1/contacts/contact_demo_123/notes",
        body: {
          contactId: "contact_demo_123",
          note: "Follow up with the demo account next week.",
          owner: "agent@example.invalid"
        }
      }
    ],
    "responses.json": [
      {
        id: "crm-create-note-dry-run",
        requestId: "crm-create-note",
        status: "dry_run",
        body: {
          wouldCreate: true,
          externalWrite: false,
          previewId: "preview_note_001"
        }
      }
    ],
    "approvals.json": [
      {
        id: "approval-crm-create-note",
        requestId: "crm-create-note",
        required: true,
        prompt: "Approve creating a CRM note for contact_demo_123?"
      }
    ],
    "redactions.json": [
      {
        path: "$.requests[0].body.owner",
        reason: "Synthetic email placeholder documents where owner data would appear."
      }
    ]
  };
}

function validateBundleMetadata(metadata, findings) {
  if (!isObject(metadata)) {
    findings.push(finding("error", "bundle.json", "Expected an object."));
    return;
  }
  if (!isNonEmptyString(metadata.name)) {
    findings.push(finding("error", "bundle.json", "name must be a non-empty string."));
  }
  if (!isNonEmptyString(metadata.version)) {
    findings.push(finding("error", "bundle.json", "version must be a non-empty string."));
  }
  if (!Array.isArray(metadata.connectors) || metadata.connectors.length === 0) {
    findings.push(finding("error", "bundle.json", "connectors must be a non-empty array."));
    return;
  }
  metadata.connectors.forEach((connector, index) => {
    if (!isNonEmptyString(connector)) {
      findings.push(finding("error", "bundle.json", `connectors[${index}] must be a non-empty string.`));
    }
  });
  for (const field of ["description", "generatedBy"]) {
    if (field in metadata && typeof metadata[field] !== "string") {
      findings.push(finding("error", "bundle.json", `${field} must be a string when provided.`));
    }
  }
}

function validateEntries(file, entries, findings, requiredKeys) {
  if (!Array.isArray(entries)) {
    findings.push(finding("error", file, "Expected an array."));
    return;
  }

  const ids = new Set();
  entries.forEach((entry, index) => {
    if (Array.isArray(entry) || entry === null || typeof entry !== "object") {
      findings.push(finding("error", file, `Entry ${index} must be an object.`));
      return;
    }
    for (const key of requiredKeys) {
      if (!(key in entry)) {
        findings.push(finding("error", file, `Entry ${index} is missing ${key}.`));
      }
    }
    if (Object.hasOwn(entry, "id")) {
      if (ids.has(entry.id)) {
        findings.push(finding("error", file, `Duplicate id ${entry.id}.`));
      }
      ids.add(entry.id);
    }
  });
}

function validateRequestShape(requests, findings) {
  if (!Array.isArray(requests)) return;

  requests.forEach((request, index) => {
    if (!isObject(request)) return;
    for (const field of ["id", "connector", "operation", "method", "path"]) {
      validateNonEmptyString("requests.json", request, index, field, findings);
    }
    for (const field of Object.keys(request)) {
      if (!["id", "connector", "operation", "method", "path", "body"].includes(field)) {
        findings.push(finding("error", "requests.json", `Entry ${index} contains undeclared property ${field}.`));
      }
    }
    validateObjectField("requests.json", request, index, "body", findings);
  });
}

function validateRequestConnectors(metadata, requests, findings) {
  if (!isObject(metadata) || !Array.isArray(metadata.connectors) || !Array.isArray(requests)) return;

  const declaredConnectors = new Set(metadata.connectors.filter(isNonEmptyString));
  requests.forEach((request, index) => {
    if (!isObject(request) || !isNonEmptyString(request.connector)) return;
    if (!declaredConnectors.has(request.connector)) {
      findings.push(finding(
        "error",
        "requests.json",
        `Entry ${index} connector ${request.connector} is not declared in bundle.json connectors.`
      ));
    }
  });
}

function validateResponseShape(responses, findings) {
  if (!Array.isArray(responses)) return;

  responses.forEach((response, index) => {
    if (!isObject(response)) return;
    for (const field of ["id", "requestId"]) {
      validateNonEmptyString("responses.json", response, index, field, findings);
    }
    if ("status" in response && !RESPONSE_STATUSES.has(response.status)) {
      findings.push(finding(
        "error",
        "responses.json",
        `Entry ${index} status must be one of: ${[...RESPONSE_STATUSES].join(", ")}.`
      ));
    }
    validateObjectField("responses.json", response, index, "body", findings);
  });
}

function validateApprovalShape(approvals, findings) {
  if (!Array.isArray(approvals)) return;

  approvals.forEach((approval, index) => {
    if (!isObject(approval)) return;
    for (const field of ["id", "requestId", "prompt"]) {
      validateNonEmptyString("approvals.json", approval, index, field, findings);
    }
    if ("required" in approval && typeof approval.required !== "boolean") {
      findings.push(finding(
        "error",
        "approvals.json",
        `Entry ${index} required must be a boolean.`
      ));
    }
  });
}

function validateNonEmptyString(file, entry, index, field, findings) {
  if (field in entry && !isNonEmptyString(entry[field])) {
    findings.push(finding("error", file, `Entry ${index} ${field} must be a non-empty string.`));
  }
}

function validateObjectField(file, entry, index, field, findings) {
  if (field in entry && !isObject(entry[field])) {
    findings.push(finding("error", file, `Entry ${index} ${field} must be an object.`));
  }
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function displayString(value) {
  return isNonEmptyString(value) ? value : "unknown";
}

function markdownText(value) {
  return normalizeReviewText(value).replace(/[\\`*_\[\]<>#|]/g, "\\$&");
}

function markdownCode(value) {
  const content = normalizeReviewText(value);
  const longestRun = Math.max(0, ...[...content.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longestRun + 1);
  const padding = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${fence}${padding}${content}${padding}${fence}`;
}

function normalizeReviewText(value) {
  return String(value).replace(/\s+/gu, " ").trim();
}

function validateRequestReferences(requests, entries, file, findings) {
  if (!Array.isArray(requests) || !Array.isArray(entries)) return;

  const requestIds = new Set(
    requests
      .filter(isObject)
      .map((request) => request.id)
      .filter(Boolean)
  );
  for (const entry of entries) {
    if (!isObject(entry)) continue;
    if (entry.requestId && !requestIds.has(entry.requestId)) {
      findings.push(finding("error", file, `Unknown requestId ${entry.requestId}.`));
    }
  }
}

function validateApprovalRequirements(requests, approvals, findings) {
  if (!Array.isArray(requests) || !Array.isArray(approvals)) return;

  const requestsById = new Map(
    requests
      .filter(isObject)
      .map((request) => [request.id, request])
  );
  const approvalRequestIds = new Set();
  for (const approval of approvals) {
    if (!isObject(approval)) continue;
    const request = requestsById.get(approval.requestId);
    if (!request?.method || isSafeMethod(request.method)) continue;
    approvalRequestIds.add(approval.requestId);

    if (approval.required !== true) {
      findings.push(finding(
        "error",
        "approvals.json",
        `Approval ${approval.id ?? approval.requestId} must set required to boolean true for ${request.method} request ${request.id}.`
      ));
    }
  }

  for (const request of requests) {
    if (!isObject(request)) continue;
    if (!request?.id || !request.method || isSafeMethod(request.method)) continue;
    if (!approvalRequestIds.has(request.id)) {
      findings.push(finding(
        "error",
        "approvals.json",
        `${normalizeMethod(request.method)} request ${request.id} requires an approval with required set to boolean true.`
      ));
    }
  }
}

function isSafeMethod(method) {
  return SAFE_METHODS.has(normalizeMethod(method));
}

function normalizeMethod(method) {
  return String(method).trim().toUpperCase();
}

function validateRedactions(redactions, bundle, findings) {
  if (!Array.isArray(redactions)) {
    findings.push(finding("error", "redactions.json", "Expected an array."));
    return;
  }

  const paths = new Set();
  redactions.forEach((item, index) => {
    if (!isObject(item)) {
      findings.push(finding("error", "redactions.json", `Entry ${index} must be an object.`));
      return;
    }

    for (const field of ["path", "reason"]) {
      if (!(field in item)) {
        findings.push(finding("error", "redactions.json", `Entry ${index} is missing ${field}.`));
      } else if (!isNonEmptyString(item[field])) {
        findings.push(finding(
          "error",
          "redactions.json",
          `Entry ${index} ${field} must be a non-empty string.`
        ));
      }
    }

    if (isNonEmptyString(item.path)) paths.add(item.path);
  });

  const serialized = JSON.stringify(bundle);
  if (serialized.includes("@") && ![...paths].some((item) => /owner|email|assignee|recipient|sender/i.test(item))) {
    findings.push(finding("warning", "redactions.json", "Email-like fixture data should be covered by a redaction path."));
  }
}

function scanSensitiveFields(bundle, findings) {
  const sources = [
    ["bundle.json", bundle["bundle.json"]],
    ["requests.json", bundle["requests.json"]],
    ["responses.json", bundle["responses.json"]],
    ["approvals.json", bundle["approvals.json"]]
  ];

  for (const [file, value] of sources) {
    for (const field of findSensitiveFields(value)) {
      findings.push(finding("error", file, `Sensitive-looking field ${field} must not contain fixture values.`));
    }
  }
}

function findSensitiveFields(value, prefix = "$", found = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => findSensitiveFields(item, `${prefix}[${index}]`, found));
  } else if (isObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const fieldPath = `${prefix}.${key}`;
      if (SENSITIVE_FIELD_NAMES.test(key) && child !== null && child !== undefined && child !== "") {
        found.push(fieldPath);
      } else {
        findSensitiveFields(child, fieldPath, found);
      }
    }
  }
  return found;
}

function scanSecretLikeValues(bundle, findings) {
  const serialized = JSON.stringify(bundle);
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(serialized)) {
      findings.push(finding("error", "bundle", `Secret-like value matched ${pattern.source}.`));
    }
  }
}

function result(directory, bundle, findings) {
  return {
    directory,
    ok: !findings.some((item) => item.severity === "error"),
    findings,
    bundle
  };
}

function finding(severity, file, message) {
  return { severity, file, message };
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function writeJson(file, value, options) {
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`, options);
}
