import { inspect } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { processDeletionRequest } from "../src/deletion.js";
import { ensureAccount, saveSnapshot } from "../src/ingest/store.js";
import { Secret } from "../src/secret.js";
import { db, harness, resetDb, rows, TOKEN_VALUE } from "./helpers.js";

beforeEach(resetDb);

async function counts() {
  return {
    creators: await db.creator.count(),
    accounts: await db.platformAccount.count(),
    snapshots: await db.profileSnapshot.count(),
    topics: await db.creatorTopic.count(),
  };
}

describe("ingestion: outcomes", () => {
  it("saves successful profiles as dated snapshots with source and status", async () => {
    const h = harness();
    const s = await h.run(rows(["alpha_synth", "beta_synth"]));
    expect(s).toMatchObject({ attempted: 2, saved: 2, unavailable: 0, failed: 0, stopReason: "completed" });

    const snap = await db.profileSnapshot.findFirstOrThrow({ where: { account: { handle: "alpha_synth" } } });
    expect(snap).toMatchObject({ source: "ig_business_discovery", status: "ok", observedOn: "2026-11-27" });
    expect(snap.followersCount).toBeGreaterThan(0);
    expect(snap.retainUntil.getTime()).toBeGreaterThan(snap.observedAt.getTime());

    const acc = await db.platformAccount.findFirstOrThrow({ where: { handle: "alpha_synth" } });
    expect(acc).toMatchObject({ status: "active", currentFollowers: snap.followersCount, currentSnapshotId: snap.id });
  });

  it("stores a missing follower count as NULL, never 0", async () => {
    const h = harness();
    await h.run(rows(["nofollowers_quiet_synth"]));
    const snap = await db.profileSnapshot.findFirstOrThrow();
    expect(snap.status).toBe("ok");
    expect(snap.followersCount).toBeNull();
    expect(snap.mediaCount).not.toBeNull(); // other fields still saved
    const acc = await db.platformAccount.findFirstOrThrow();
    expect(acc.currentFollowers).toBeNull();
  });

  it("stores not-found and personal accounts as status snapshots with no metrics", async () => {
    const h = harness();
    const s = await h.run(rows(["notfound_x_synth", "personal_y_synth"]));
    expect(s).toMatchObject({ attempted: 2, saved: 0, unavailable: 2 });
    const snaps = await db.profileSnapshot.findMany({ orderBy: { status: "asc" } });
    expect(snaps.map((x) => x.status)).toEqual(["not_found", "personal_account"]);
    for (const x of snaps) {
      expect(x.followersCount).toBeNull();
      expect(x.biography).toBeNull();
    }
    const accounts = await db.platformAccount.findMany();
    expect(accounts.map((a) => a.status).sort()).toEqual(["not_found", "personal_account"]);
  });
});

describe("ingestion: re-runs are safe", () => {
  it("running the same input twice on the same day adds no rows and makes no calls", async () => {
    const h = harness();
    const input = rows(["alpha_synth", "beta_synth", "notfound_z_synth"]);
    await h.run(input);
    const before = await counts();
    const callsBefore = h.transport.requests.length;

    const second = await h.run(input);
    expect(await counts()).toEqual(before);
    expect(h.transport.requests.length).toBe(callsBefore);
    expect(second).toMatchObject({ attempted: 0, skippedFresh: 3 });
  });

  it("a run on a later day adds one snapshot per handle and still one account", async () => {
    const h = harness();
    const input = rows(["alpha_synth", "beta_synth"]);
    await h.run(input);
    h.clock.advanceDays(1);
    await h.run(input);
    expect(await counts()).toMatchObject({ creators: 2, accounts: 2, snapshots: 4 });
  });

  it("saving the same (account, source, day) twice updates one row instead of adding another", async () => {
    // Covers a crash between the snapshot write and the run bookkeeping,
    // where the next run calls the API again for the same handle.
    const { accountId } = await ensureAccount(db, { platform: "instagram", handle: "alpha_synth", market: "ZA", topics: [], firstSource: "test" });
    const at = new Date("2026-11-27T10:00:00Z");
    await saveSnapshot(db, { accountId, source: "ig_business_discovery", status: "ok", observedAt: at, profile: { followers_count: 100 } });
    await saveSnapshot(db, { accountId, source: "ig_business_discovery", status: "ok", observedAt: new Date(at.getTime() + 3600_000), profile: { followers_count: 120 } });
    const snaps = await db.profileSnapshot.findMany();
    expect(snaps).toHaveLength(1);
    expect(snaps[0].followersCount).toBe(120);
  });

  it("processes in small runs: 5, then 25", async () => {
    const h = harness();
    const input = rows(Array.from({ length: 30 }, (_, i) => `creator_${String(i).padStart(2, "0")}_synth`));

    const first = await h.run(input, { limit: 5 });
    expect(first).toMatchObject({ attempted: 5, saved: 5, remaining: 25, stopReason: "limit_reached" });

    const second = await h.run(input, { limit: 25 });
    expect(second).toMatchObject({ attempted: 25, saved: 25, skippedFresh: 5, remaining: 0, stopReason: "completed" });
    expect(await db.platformAccount.count()).toBe(30);
  });

  it("topics from a re-import are merged, not duplicated", async () => {
    const h = harness();
    await h.run(rows(["alpha_synth"], "ZA", ["food"]));
    h.clock.advanceDays(1);
    await h.run(rows(["alpha_synth"], "ZA", ["food", "travel"]));
    const topics = await db.creatorTopic.findMany({ orderBy: { topic: "asc" } });
    expect(topics.map((t) => t.topic)).toEqual(["food", "travel"]);
  });
});

describe("ingestion: errors, retries and stopping", () => {
  it("retries a temporary network failure with back-off and then saves", async () => {
    const h = harness();
    const s = await h.run(rows(["flaky_wobbly_synth"]), { baseBackoffMs: 100, maxRetries: 2 });
    expect(s).toMatchObject({ saved: 1, failed: 0 });
    expect(h.sleeps).toEqual([100, 200]); // exponential
    const item = await db.ingestionRunItem.findFirstOrThrow();
    expect(item).toMatchObject({ outcome: "saved", attempts: 3 });
  });

  it("caps retries and records the failure without saving a snapshot", async () => {
    const h = harness();
    const s = await h.run(rows(["down_always_synth", "alpha_synth"]), { maxRetries: 2, baseBackoffMs: 1 });
    expect(s).toMatchObject({ attempted: 2, saved: 1, failed: 1 });
    const item = await db.ingestionRunItem.findFirstOrThrow({ where: { handle: "down_always_synth" } });
    expect(item).toMatchObject({ outcome: "failed_transient", attempts: 3 });
    expect(await db.platformAccount.count({ where: { handle: "down_always_synth" } })).toBe(0);
  });

  it("stops after several handles in a row fail on the network", async () => {
    const h = harness();
    const s = await h.run(rows(["down_a_synth", "down_b_synth", "down_c_synth", "alpha_synth"]), {
      baseBackoffMs: 1,
      maxConsecutiveFailures: 3,
    });
    expect(s).toMatchObject({ stopReason: "network_unavailable", failed: 3, notAttempted: 1, remaining: 4 });
  });

  it("stops at once on an expired token, makes no further calls, and says what to do", async () => {
    const h = harness({ expireTokenAfterCalls: 3 });
    const input = rows(["a1_synth", "a2_synth", "a3_synth", "a4_synth", "a5_synth"]);
    const s = await h.run(input);
    expect(s).toMatchObject({ stopReason: "token_error", attempted: 3, saved: 2, failed: 1, notAttempted: 2 });
    expect(s.stopDetail).toMatch(/Refresh the access token/);
    expect(h.transport.requests).toHaveLength(3); // no retry of a token error
  });

  it("stops on a rate-limit response and reports the usage percentage", async () => {
    const h = harness();
    const s = await h.run(rows(["alpha_synth", "ratelimit_wall_synth", "beta_synth"]));
    expect(s.stopReason).toBe("rate_limited");
    expect(s.stopDetail).toMatch(/usage \d+%/);
    expect(s).toMatchObject({ saved: 1, notAttempted: 1 });
  });

  it("stops when usage passes the hard limit", async () => {
    // Budget 20 calls, 17 already used: the 1st call reports 90%.
    const h = harness({ callBudget: 20, initialCalls: 17 });
    const s = await h.run(rows(["a1_synth", "a2_synth", "a3_synth"]), { hardUsagePct: 90 });
    expect(s).toMatchObject({ stopReason: "usage_high", attempted: 1, saved: 1, notAttempted: 2, lastUsagePct: 90 });
  });

  it("pauses (backs off) when usage passes the soft limit", async () => {
    const h = harness({ callBudget: 20, initialCalls: 14 }); // 75%, 80%
    const s = await h.run(rows(["a1_synth", "a2_synth"]), { softUsagePct: 75, hardUsagePct: 95, softUsagePauseMs: 5000 });
    expect(s).toMatchObject({ stopReason: "completed", saved: 2 });
    expect(h.sleeps).toContain(5000);
  });

  it("skips a handle suppressed by a deletion request without calling the API", async () => {
    await processDeletionRequest(db, "instagram", "gone_synth");
    const h = harness();
    const s = await h.run(rows(["gone_synth", "alpha_synth"]));
    expect(s).toMatchObject({ skippedSuppressed: 1, attempted: 1 });
    expect(h.transport.requests.some((r) => r.params.fields.includes("gone_synth"))).toBe(false);
    expect(await db.platformAccount.count({ where: { handle: "gone_synth" } })).toBe(0);
  });
});

describe("the token is never printed or stored", () => {
  it("Secret refuses to print itself", () => {
    const s = new Secret(TOKEN_VALUE);
    expect(String(s)).toBe("[redacted]");
    expect(`${s}`).toBe("[redacted]");
    expect(JSON.stringify({ s })).not.toContain(TOKEN_VALUE);
    expect(inspect({ s })).not.toContain(TOKEN_VALUE);
  });

  it("even when the API error echoes the token, it does not reach logs, run rows or the summary", async () => {
    const h = harness();
    // The fixture puts the raw token in the 190 error message.
    const s = await h.run(rows(["alpha_synth", "expired_now_synth", "beta_synth", "flaky_x_synth", "down_y_synth"]), {
      baseBackoffMs: 1,
    });
    expect(s.stopReason).toBe("token_error");

    const everything = JSON.stringify({
      logs: h.logger.lines,
      summary: s,
      runs: await db.ingestionRun.findMany(),
      items: await db.ingestionRunItem.findMany(),
      snapshots: await db.profileSnapshot.findMany(),
    });
    expect(everything).not.toContain(TOKEN_VALUE);
    expect(everything).toContain("[redacted]"); // proves the scrub ran, not that the text was absent
  });
});
