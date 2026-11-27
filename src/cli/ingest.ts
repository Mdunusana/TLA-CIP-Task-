// npm run ingest -- --file data/sample-handles.csv --limit 5
//
// Options:
//   --file <path>         CSV with handle,market[,topics]       (required)
//   --limit <n>           max handles to call this run          (default 5)
//   --budget <n>          fixture: calls allowed per window     (default 200)
//   --used <n>            fixture: calls already used           (default 0)
//   --expire-after <n>    fixture: token expires at call n
//   --no-pause            don't actually wait during back-off (demo speed)
//
// Exit codes: 0 completed/limit reached, 1 stopped early, 2 bad input.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";
import { createDb } from "../db.js";
import { consoleLogger } from "../logger.js";
import { Secret } from "../secret.js";
import { parseHandlesCsv } from "../ingest/csv.js";
import { BusinessDiscoveryClient } from "../ingest/instagram/client.js";
import { FakeGraphTransport } from "../ingest/instagram/fakeTransport.js";
import { formatSummary, runIngestion } from "../ingest/pipeline.js";

try {
  process.loadEnvFile();
} catch {
  /* no .env file: fall back to the real environment */
}

const { values } = parseArgs({
  options: {
    file: { type: "string" },
    limit: { type: "string", default: "5" },
    budget: { type: "string", default: "200" },
    used: { type: "string", default: "0" },
    "expire-after": { type: "string" },
    "no-pause": { type: "boolean", default: false },
  },
});

function fail(msg: string): never {
  console.error(`Error: ${msg}`);
  process.exit(2);
}

if (!values.file) fail("--file is required");
const limit = Number(values.limit);
if (!Number.isInteger(limit) || limit < 1) fail("--limit must be a positive whole number");

const rawToken = process.env.IG_ACCESS_TOKEN;
if (!rawToken) fail("IG_ACCESS_TOKEN is not set. Copy .env.example to .env (synthetic value). No calls were made.");
const token = new Secret(rawToken);

const parsed = parseHandlesCsv(readFileSync(values.file, "utf8"));
if (parsed.rejected.length > 0) {
  console.log(`Rejected ${parsed.rejected.length} row(s) before any API call:`);
  for (const r of parsed.rejected) console.log(`  line ${r.line}: ${r.reason}   [${r.raw}]`);
}

const transport = new FakeGraphTransport({
  callBudget: Number(values.budget),
  initialCalls: Number(values.used),
  expireTokenAfterCalls: values["expire-after"] ? Number(values["expire-after"]) : undefined,
});
const client = new BusinessDiscoveryClient(transport, "17841400000000000", token);

const db = createDb();
const summary = await runIngestion(db, client, parsed.valid, {
  limit,
  inputFile: basename(values.file),
  logger: consoleLogger,
  secrets: [token],
  baseBackoffMs: values["no-pause"] ? 0 : 500,
  softUsagePauseMs: values["no-pause"] ? 0 : 2_000,
});
await db.$disconnect();

console.log(formatSummary(summary, parsed.rejected.length));
process.exit(["completed", "limit_reached"].includes(summary.stopReason) ? 0 : 1);
