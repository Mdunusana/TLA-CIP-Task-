// npm run delete-creator -- --platform instagram --handle some_handle_synth
// Honours a removal request: deletes the creator everywhere and suppresses the
// handle so later imports skip it.

import { parseArgs } from "node:util";
import { createDb } from "../db.js";
import { isPlatform } from "../domain.js";
import { processDeletionRequest } from "../deletion.js";

const { values } = parseArgs({
  options: { platform: { type: "string", default: "instagram" }, handle: { type: "string" } },
});
if (!values.handle || !values.platform || !isPlatform(values.platform)) {
  console.error("Usage: npm run delete-creator -- --platform instagram --handle <handle>");
  process.exit(2);
}

const db = createDb();
const summary = await processDeletionRequest(db, values.platform, values.handle);
await db.$disconnect();
console.log("Deletion request completed:");
console.log(JSON.stringify(summary, null, 2));
