// Creates two synthetic organisations, each with a shortlist and private
// notes on some of the ingested creators. Run after `npm run ingest`.

import { createDb } from "../db.js";
import { forOrg } from "../tenant/scoped.js";

const db = createDb();

const orgs = [
  { id: "org_demo_a", name: "Demo Brand A (synthetic)" },
  { id: "org_demo_b", name: "Demo Brand B (synthetic)" },
];
for (const o of orgs) {
  await db.organisation.upsert({ where: { id: o.id }, create: o, update: { name: o.name } });
}

const accounts = await db.platformAccount.findMany({
  where: { status: "active" },
  orderBy: { handle: "asc" },
  take: 6,
  select: { handle: true, creatorId: true },
});
if (accounts.length === 0) {
  console.log("No active creators yet. Run `npm run ingest -- --file data/sample-handles.csv --limit 5` first.");
  process.exit(1);
}

const a = await forOrg(db, "org_demo_a");
const b = await forOrg(db, "org_demo_b");
const slA = await a.findOrCreateShortlist("Summer launch (A)");
const slB = await b.findOrCreateShortlist("Back to school (B)");

// Both organisations shortlist the first creator, with different notes, so the
// boundary is visible in the API.
for (const [i, acc] of accounts.entries()) {
  if (i % 2 === 0) await a.addToShortlist(slA.id, acc.creatorId, `A-only note: rate card received for @${acc.handle}`);
  if (i < 3) await b.addToShortlist(slB.id, acc.creatorId, `B-only note: do not contact before Jan for @${acc.handle}`);
}

console.log("Seeded organisations:");
for (const o of orgs) console.log(`  ${o.id}  ${o.name}`);
console.log(`Notes added on ${accounts.length} creators. Try:`);
console.log(`  curl -H "x-org-id: org_demo_a" "http://localhost:3000/api/discover?market=ZA"`);
await db.$disconnect();
