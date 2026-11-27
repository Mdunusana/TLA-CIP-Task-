// Two organisations, one shared creator pool. These tests try to get Org B's
// private notes out through every read path Org A has: Discover (every page,
// many filter combinations), the CSV export, the HTTP API, and writes
// against B's shortlist.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeHandler } from "../src/api.js";
import { discover, exportDiscoverCsv } from "../src/discover/discover.js";
import { forOrg, NotFoundError, type OrgScope } from "../src/tenant/scoped.js";
import { db, harness, resetDb, rows } from "./helpers.js";

// Distinctive strings. If either ever shows up in the other org's output, it leaked.
const A_SECRET = "A-PRIVATE-7781";
const B_SECRET = "B-PRIVATE-4402";

let a: OrgScope;
let b: OrgScope;
let bShortlistId: string;
let sharedCreatorId: string;

beforeAll(async () => {
  await resetDb();
  const h = harness();
  const za = Array.from({ length: 23 }, (_, i) => `za_creator_${i}_synth`);
  const ke = Array.from({ length: 17 }, (_, i) => `ke_creator_${i}_synth`);
  await h.run(rows(za, "ZA", ["food"]));
  await h.run(rows(ke, "KE", ["music"]));
  await h.run(rows(["nofollowers_tenant_synth"], "ZA", ["food"]));

  await db.organisation.create({ data: { id: "org_a", name: "Org A" } });
  await db.organisation.create({ data: { id: "org_b", name: "Org B" } });
  a = await forOrg(db, "org_a");
  b = await forOrg(db, "org_b");

  const creators = await db.creator.findMany({ orderBy: { id: "asc" } });
  sharedCreatorId = creators[0].id;
  const slA = await a.createShortlist(`A list ${A_SECRET}`);
  const slB = await b.createShortlist(`B list ${B_SECRET}`);
  bShortlistId = slB.id;

  // Both orgs note the same creator; B also notes every creator.
  await a.addToShortlist(slA.id, sharedCreatorId, `A note ${A_SECRET}`);
  for (const c of creators) await b.addToShortlist(slB.id, c.id, `B note ${B_SECRET} on ${c.id}`);
});

describe("Discover keeps private notes inside their organisation", () => {
  it("both orgs see the same public profile, each with only its own note", async () => {
    const pageA = await discover(db, a, { page: 1, pageSize: 100 });
    const pageB = await discover(db, b, { page: 1, pageSize: 100 });
    const itemA = pageA.items.find((i) => i.creatorId === sharedCreatorId)!;
    const itemB = pageB.items.find((i) => i.creatorId === sharedCreatorId)!;

    // Shared public data is identical.
    expect({ ...itemA, myShortlists: [] }).toEqual({ ...itemB, myShortlists: [] });
    // Private data is not.
    expect(itemA.myShortlists).toEqual([{ shortlistId: expect.any(String), shortlistName: `A list ${A_SECRET}`, note: `A note ${A_SECRET}` }]);
    expect(itemB.myShortlists.map((s) => s.note)).toEqual([`B note ${B_SECRET} on ${sharedCreatorId}`]);
  });

  it("no filter combination or page shows Org A anything of Org B's", async () => {
    const markets = [undefined, "ZA", "KE"] as const;
    const topics = [undefined, "food", "music", "nope"];
    const ranges = [{}, { minFollowers: 1000 }, { maxFollowers: 100_000 }, { minFollowers: 5_000, maxFollowers: 300_000 }];
    let pagesChecked = 0;

    for (const market of markets)
      for (const topic of topics)
        for (const range of ranges)
          for (const pageSize of [1, 7, 100]) {
            for (let page = 1; ; page++) {
              const res = await discover(db, a, { market, topic, ...range, page, pageSize });
              const json = JSON.stringify(res);
              expect(json).not.toContain(B_SECRET);
              for (const it of res.items) {
                for (const s of it.myShortlists) expect(s.shortlistId).not.toBe(bShortlistId);
              }
              pagesChecked++;
              if (page >= res.totalPages) break;
            }
          }
    expect(pagesChecked).toBeGreaterThan(200);
  });

  it("the reverse holds too: Org B never sees Org A's note", async () => {
    const res = await discover(db, b, { page: 1, pageSize: 100 });
    expect(JSON.stringify(res)).not.toContain(A_SECRET);
  });
});

describe("CSV export keeps private notes inside their organisation", () => {
  it("Org A's export has A's note and none of B's, for every filter", async () => {
    for (const f of [{}, { market: "ZA" as const }, { market: "KE" as const }, { topic: "food" }, { minFollowers: 10 }]) {
      const csv = await exportDiscoverCsv(db, a, f);
      expect(csv).not.toContain(B_SECRET);
    }
    const all = await exportDiscoverCsv(db, a, {});
    expect(all).toContain(A_SECRET);
    expect(all.trim().split("\n")).toHaveLength(1 + (await db.platformAccount.count({ where: { status: "active" } })));
  });

  it("Org B's export has B's notes and none of A's", async () => {
    const csv = await exportDiscoverCsv(db, b, {});
    expect(csv).toContain(B_SECRET);
    expect(csv).not.toContain(A_SECRET);
  });

  it("unknown follower counts export as an empty cell, not 0", async () => {
    const csv = await exportDiscoverCsv(db, a, {});
    const line = csv.split("\n").find((l) => l.includes("nofollowers_tenant_synth"))!;
    const cells = line.split(",");
    expect(cells[4]).toBe(""); // followers
  });
});

describe("writes cannot cross the boundary", () => {
  it("Org A cannot add to or overwrite a note in Org B's shortlist", async () => {
    await expect(a.addToShortlist(bShortlistId, sharedCreatorId, "A overwrites")).rejects.toBeInstanceOf(NotFoundError);
    const entry = await db.shortlistEntry.findFirstOrThrow({ where: { shortlistId: bShortlistId, creatorId: sharedCreatorId } });
    expect(entry.note).toContain(B_SECRET);
  });

  it("an unknown or empty organisation id gets no scope at all", async () => {
    await expect(forOrg(db, "org_does_not_exist")).rejects.toBeInstanceOf(NotFoundError);
    await expect(forOrg(db, "")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("HTTP API", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer(makeHandler(db));
    await new Promise<void>((r) => server.listen(0, r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("JSON and CSV for Org A contain no Org B data", async () => {
    const json = await fetch(`${base}/api/discover?pageSize=100`, { headers: { "x-org-id": "org_a" } });
    expect(json.status).toBe(200);
    const body = await json.text();
    expect(body).toContain(A_SECRET);
    expect(body).not.toContain(B_SECRET);

    const csv = await fetch(`${base}/api/discover/export.csv`, { headers: { "x-org-id": "org_a" } });
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    const text = await csv.text();
    expect(text).toContain(A_SECRET);
    expect(text).not.toContain(B_SECRET);
  });

  it("rejects requests without an organisation, or with an unknown one", async () => {
    expect((await fetch(`${base}/api/discover`)).status).toBe(401);
    expect((await fetch(`${base}/api/discover`, { headers: { "x-org-id": "org_x" } })).status).toBe(403);
  });

  it("rejects bad filters with 400", async () => {
    const res = await fetch(`${base}/api/discover?market=NG`, { headers: { "x-org-id": "org_a" } });
    expect(res.status).toBe(400);
  });
});

describe("structural guard", () => {
  // The boundary only holds if private tables are read in one place. Fail the
  // build if any other source file starts querying them directly.
  const ALLOWED = new Set([
    join("src", "tenant", "scoped.ts"),
    // Deletion counts and cascades entries for a removed creator across all
    // orgs; it never returns note contents.
    join("src", "deletion.ts"),
  ]);

  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
    });
  }

  it("only src/tenant/scoped.ts queries shortlists and shortlist entries", () => {
    const offenders = walk("src").filter(
      (f) => !ALLOWED.has(f) && /\.(shortlist|shortlistEntry)\s*\./.test(readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
