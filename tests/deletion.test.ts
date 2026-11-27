import { beforeEach, describe, expect, it } from "vitest";
import { handleHash, processDeletionRequest, purgeExpiredSnapshots } from "../src/deletion.js";
import { forOrg } from "../src/tenant/scoped.js";
import { db, harness, resetDb, rows } from "./helpers.js";

beforeEach(resetDb);

describe("deletion path", () => {
  it("removes the creator, snapshots, topics, run history and every org's notes, then suppresses the handle", async () => {
    const h = harness();
    await h.run(rows(["remove_me_synth", "keep_me_synth"]));
    h.clock.advanceDays(1);
    await h.run(rows(["remove_me_synth", "keep_me_synth"])); // two snapshots each

    await db.organisation.create({ data: { id: "org_a", name: "A" } });
    await db.organisation.create({ data: { id: "org_b", name: "B" } });
    const target = await db.platformAccount.findFirstOrThrow({ where: { handle: "remove_me_synth" } });
    for (const id of ["org_a", "org_b"]) {
      const scope = await forOrg(db, id);
      const sl = await scope.createShortlist("list");
      await scope.addToShortlist(sl.id, target.creatorId, `note from ${id}`);
    }

    const summary = await processDeletionRequest(db, "instagram", "@Remove_Me_Synth");
    expect(summary).toMatchObject({ creatorFound: true, accountsDeleted: 1, snapshotsDeleted: 2, shortlistEntriesDeleted: 2, runItemsDeleted: 2 });

    expect(await db.creator.count({ where: { id: target.creatorId } })).toBe(0);
    expect(await db.profileSnapshot.count({ where: { accountId: target.id } })).toBe(0);
    expect(await db.creatorTopic.count({ where: { creatorId: target.creatorId } })).toBe(0);
    expect(await db.shortlistEntry.count()).toBe(0);
    expect(await db.ingestionRunItem.count({ where: { handle: "remove_me_synth" } })).toBe(0);

    // The other creator is untouched.
    expect(await db.platformAccount.count({ where: { handle: "keep_me_synth" } })).toBe(1);
    expect(await db.profileSnapshot.count()).toBe(2);
  });

  it("keeps no plain-text handle in the audit trail", async () => {
    const h = harness();
    await h.run(rows(["remove_me_synth"]));
    await processDeletionRequest(db, "instagram", "remove_me_synth");
    const audit = JSON.stringify({
      requests: await db.deletionRequest.findMany(),
      suppressed: await db.suppressedHandle.findMany(),
    });
    expect(audit).not.toContain("remove_me_synth");
    expect(audit).toContain(handleHash("instagram", "remove_me_synth"));
  });

  it("a later import of the same handle does not bring the profile back", async () => {
    const h = harness();
    await h.run(rows(["remove_me_synth"]));
    await processDeletionRequest(db, "instagram", "remove_me_synth");
    h.clock.advanceDays(3);
    const s = await h.run(rows(["remove_me_synth"]));
    expect(s.skippedSuppressed).toBe(1);
    expect(await db.platformAccount.count()).toBe(0);
  });

  it("a request for a handle we never stored still suppresses it", async () => {
    const res = await processDeletionRequest(db, "instagram", "never_seen_synth");
    expect(res.creatorFound).toBe(false);
    expect(await db.suppressedHandle.count()).toBe(1);
  });
});

describe("retention", () => {
  it("deletes expired snapshots and clears the current value so it shows as unknown", async () => {
    const h = harness();
    await h.run(rows(["old_data_synth"]));
    const snap = await db.profileSnapshot.findFirstOrThrow();

    expect(await purgeExpiredSnapshots(db, new Date(snap.retainUntil.getTime() - 1000))).toBe(0);
    expect(await purgeExpiredSnapshots(db, new Date(snap.retainUntil.getTime() + 1000))).toBe(1);

    const acc = await db.platformAccount.findFirstOrThrow();
    expect(acc).toMatchObject({ currentFollowers: null, currentSnapshotId: null, currentObservedAt: null });
  });

  it("unavailable results expire sooner than successful ones", async () => {
    const h = harness();
    await h.run(rows(["notfound_short_synth", "full_profile_synth"]));
    const [nf, ok] = await Promise.all([
      db.profileSnapshot.findFirstOrThrow({ where: { status: "not_found" } }),
      db.profileSnapshot.findFirstOrThrow({ where: { status: "ok" } }),
    ]);
    expect(nf.retainUntil.getTime()).toBeLessThan(ok.retainUntil.getTime());
  });
});
