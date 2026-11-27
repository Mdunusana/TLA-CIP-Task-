import { createDb, type Db } from "../src/db.js";
import type { Market } from "../src/domain.js";
import type { ValidRow } from "../src/ingest/csv.js";
import { BusinessDiscoveryClient } from "../src/ingest/instagram/client.js";
import { FakeGraphTransport, type FakeTransportOptions } from "../src/ingest/instagram/fakeTransport.js";
import { runIngestion, type RunOptions } from "../src/ingest/pipeline.js";
import { memoryLogger } from "../src/logger.js";
import { Secret } from "../src/secret.js";

export const db: Db = createDb();

/** A synthetic token value that is easy to search for in logs and rows. */
export const TOKEN_VALUE = "SYNTHETIC-TOKEN-7f3a9c";

export async function resetDb() {
  // Children first.
  await db.shortlistEntry.deleteMany();
  await db.shortlist.deleteMany();
  await db.organisation.deleteMany();
  await db.ingestionRunItem.deleteMany();
  await db.ingestionRun.deleteMany();
  await db.profileSnapshot.deleteMany();
  await db.creatorTopic.deleteMany();
  await db.platformAccount.deleteMany();
  await db.creator.deleteMany();
  await db.suppressedHandle.deleteMany();
  await db.deletionRequest.deleteMany();
}

export function rows(handles: string[], market: Market = "ZA", topics: string[] = ["food"]): ValidRow[] {
  return handles.map((handle, i) => ({ line: i + 2, handle, market, topics }));
}

export function clock(iso = "2026-11-27T09:00:00.000Z") {
  let t = new Date(iso).getTime();
  return {
    now: () => new Date(t),
    advanceDays: (d: number) => {
      t += d * 24 * 60 * 60 * 1000;
    },
  };
}

export function harness(transportOpts: FakeTransportOptions = {}, tokenValue = TOKEN_VALUE) {
  const token = new Secret(tokenValue);
  const transport = new FakeGraphTransport(transportOpts);
  const client = new BusinessDiscoveryClient(transport, "17841400000000000", token);
  const logger = memoryLogger();
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  const c = clock();

  const run = (input: ValidRow[], opts: Partial<RunOptions> = {}) =>
    runIngestion(db, client, input, {
      limit: 100,
      logger,
      secrets: [token],
      sleep,
      now: c.now,
      ...opts,
    });

  return { token, transport, client, logger, sleeps, clock: c, run };
}
