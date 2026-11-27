import { beforeAll, describe, expect, it } from "vitest";
import { discover, parseDiscoverFilters, ValidationError } from "../src/discover/discover.js";
import { csvCell } from "../src/csvWrite.js";
import { forOrg, type OrgScope } from "../src/tenant/scoped.js";
import { db, harness, resetDb, rows } from "./helpers.js";

let org: OrgScope;

beforeAll(async () => {
  await resetDb();
  const h = harness();
  await h.run(rows(Array.from({ length: 12 }, (_, i) => `za_food_${i}_synth`), "ZA", ["food"]));
  await h.run(rows(Array.from({ length: 8 }, (_, i) => `ke_music_${i}_synth`), "KE", ["music"]));
  await h.run(rows(["nofollowers_mystery_synth"], "ZA", ["food"]));
  await h.run(rows(["notfound_missing_synth", "personal_private_synth"], "ZA", ["food"]));
  await db.organisation.create({ data: { id: "org_d", name: "Org D" } });
  org = await forOrg(db, "org_d");
});

const all = (f: Partial<Parameters<typeof discover>[2]> = {}) => discover(db, org, { page: 1, pageSize: 100, ...f });

describe("Discover filters", () => {
  it("only returns active accounts (not-found and personal accounts are hidden)", async () => {
    const res = await all();
    expect(res.total).toBe(21);
    expect(res.items.some((i) => i.handle.startsWith("notfound_") || i.handle.startsWith("personal_"))).toBe(false);
  });

  it("filters by market", async () => {
    const res = await all({ market: "KE" });
    expect(res.total).toBe(8);
    expect(res.items.every((i) => i.market === "KE")).toBe(true);
  });

  it("filters by topic", async () => {
    const res = await all({ topic: "music" });
    expect(res.items.every((i) => i.topics.includes("music"))).toBe(true);
    expect(res.total).toBe(8);
  });

  it("filters by platform", async () => {
    expect((await all({ platform: "youtube" })).total).toBe(0);
    expect((await all({ platform: "instagram" })).total).toBe(21);
  });

  it("follower range is inclusive and excludes unknown counts (with a note saying so)", async () => {
    const everything = await all();
    const known = everything.items.filter((i) => i.followers.value !== null).map((i) => i.followers.value!);
    const sorted = [...known].sort((x, y) => x - y);
    const min = sorted[3];
    const max = sorted[10];
    const res = await all({ minFollowers: min, maxFollowers: max });
    expect(res.total).toBe(8);
    expect(res.items.every((i) => i.followers.value! >= min && i.followers.value! <= max)).toBe(true);
    expect(res.items.some((i) => i.handle === "nofollowers_mystery_synth")).toBe(false);
    expect(res.note).toMatch(/unknown follower count/);
  });

  it("shows unknown followers as null with no fake source, sorted last", async () => {
    const res = await all();
    const last = res.items[res.items.length - 1];
    expect(last.handle).toBe("nofollowers_mystery_synth");
    expect(last.followers.value).toBeNull();
    const values = res.items.slice(0, -1).map((i) => i.followers.value!);
    expect(values).toEqual([...values].sort((x, y) => y - x));
  });

  it("every follower value carries its source and observation date", async () => {
    const res = await all();
    for (const i of res.items.filter((x) => x.followers.value !== null)) {
      expect(i.followers.source).toBe("ig_business_discovery");
      expect(i.followers.observedAt).toMatch(/^2026-11-27T/);
    }
  });
});

describe("Discover pagination", () => {
  it("pages do not overlap and together cover every result", async () => {
    const seen: string[] = [];
    for (let page = 1; page <= 5; page++) {
      const res = await discover(db, org, { page, pageSize: 5 });
      expect(res.totalPages).toBe(5);
      seen.push(...res.items.map((i) => i.accountId));
    }
    expect(seen).toHaveLength(21);
    expect(new Set(seen).size).toBe(21);
  });

  it("a page past the end is empty, not an error", async () => {
    const res = await discover(db, org, { page: 99, pageSize: 5 });
    expect(res.items).toEqual([]);
  });
});

describe("filter validation", () => {
  const p = (q: string) => parseDiscoverFilters(new URLSearchParams(q));
  it("parses good input", () => {
    expect(p("market=za&platform=Instagram&minFollowers=10&maxFollowers=20&topic=Food&page=2&pageSize=10")).toEqual({
      market: "ZA",
      platform: "instagram",
      minFollowers: 10,
      maxFollowers: 20,
      topic: "food",
      page: 2,
      pageSize: 10,
    });
  });
  it.each(["market=NG", "platform=tiktok", "minFollowers=-1", "minFollowers=abc", "minFollowers=10&maxFollowers=5", "pageSize=1000", "page=0"])(
    "rejects %s",
    (q) => expect(() => p(q)).toThrow(ValidationError),
  );
});

describe("CSV cells", () => {
  it("leaves unknown empty and neutralises spreadsheet formulas", () => {
    expect(csvCell(null)).toBe("");
    expect(csvCell(0)).toBe("0");
    expect(csvCell("=HYPERLINK(\"x\")")).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell("a,b")).toBe('"a,b"');
  });
});
