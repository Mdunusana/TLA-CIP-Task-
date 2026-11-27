// Deletes snapshots past their retention date. Meant to run daily (cron).
import { createDb } from "../db.js";
import { purgeExpiredSnapshots } from "../deletion.js";

const db = createDb();
const n = await purgeExpiredSnapshots(db);
console.log(`Retention: deleted ${n} expired snapshot(s).`);
await db.$disconnect();
