// Deletion path and retention.
//
// A removal request ("please delete my data") is honoured by:
//   1. deleting the Creator row, which cascades to accounts, snapshots, topics
//      and every organisation's shortlist entries and notes for that creator;
//   2. deleting IngestionRunItems that mention the handle;
//   3. adding a SuppressedHandle (a hash, not the handle) so a later CSV
//      import skips the handle instead of re-creating the profile;
//   4. recording a DeletionRequest with counts only, for the audit trail.
//
// Steps 1-4 run in a single transaction: either all of it happens or none.

import { createHash } from "node:crypto";
import type { Db } from "./db.js";
import type { Platform } from "./domain.js";

export function handleHash(platform: Platform, handle: string): string {
  return createHash("sha256").update(`${platform}:${handle.toLowerCase()}`).digest("hex");
}

export async function isSuppressed(db: Db, platform: Platform, handle: string): Promise<boolean> {
  const row = await db.suppressedHandle.findUnique({
    where: { platform_handleHash: { platform, handleHash: handleHash(platform, handle) } },
  });
  return row !== null;
}

export interface DeletionSummary {
  requestId: string;
  creatorFound: boolean;
  accountsDeleted: number;
  snapshotsDeleted: number;
  shortlistEntriesDeleted: number;
  runItemsDeleted: number;
}

export async function processDeletionRequest(
  db: Db,
  platform: Platform,
  rawHandle: string,
  now: Date = new Date(),
): Promise<DeletionSummary> {
  const handle = rawHandle.trim().replace(/^@/, "").toLowerCase();
  const hash = handleHash(platform, handle);

  return db.$transaction(async (tx) => {
    const account = await tx.platformAccount.findUnique({
      where: { platform_handle: { platform, handle } },
      include: { creator: { include: { accounts: true } } },
    });

    let accountsDeleted = 0;
    let snapshotsDeleted = 0;
    let shortlistEntriesDeleted = 0;
    const handlesToForget = [{ platform, handle }];

    if (account) {
      const creatorId = account.creatorId;
      const accountIds = account.creator.accounts.map((a) => a.id);
      handlesToForget.push(...account.creator.accounts.map((a) => ({ platform: a.platform as Platform, handle: a.handle })));
      snapshotsDeleted = await tx.profileSnapshot.count({ where: { accountId: { in: accountIds } } });
      shortlistEntriesDeleted = await tx.shortlistEntry.count({ where: { creatorId } });
      accountsDeleted = accountIds.length;
      await tx.creator.delete({ where: { id: creatorId } }); // cascades
    }

    const runItems = await tx.ingestionRunItem.deleteMany({ where: { OR: handlesToForget } });

    for (const h of handlesToForget) {
      const hh = handleHash(h.platform, h.handle);
      await tx.suppressedHandle.upsert({
        where: { platform_handleHash: { platform: h.platform, handleHash: hh } },
        create: { platform: h.platform, handleHash: hh, createdAt: now },
        update: {},
      });
    }

    const summary = {
      creatorFound: account !== null,
      accountsDeleted,
      snapshotsDeleted,
      shortlistEntriesDeleted,
      runItemsDeleted: runItems.count,
    };
    const req = await tx.deletionRequest.create({
      data: { platform, handleHash: hash, receivedAt: now, completedAt: now, summary: JSON.stringify(summary) },
    });
    return { requestId: req.id, ...summary };
  });
}

/**
 * Delete snapshots whose retention date has passed. If an account's current
 * snapshot is removed, its denormalised values are cleared too, so Discover
 * shows "unknown" rather than an expired number.
 */
export async function purgeExpiredSnapshots(db: Db, now: Date = new Date()): Promise<number> {
  return db.$transaction(async (tx) => {
    const expired = await tx.profileSnapshot.findMany({ where: { retainUntil: { lt: now } }, select: { id: true } });
    const ids = expired.map((e) => e.id);
    if (ids.length === 0) return 0;
    await tx.platformAccount.updateMany({
      where: { currentSnapshotId: { in: ids } },
      data: { currentSnapshotId: null, currentFollowers: null, currentObservedAt: null, currentSource: null },
    });
    const res = await tx.profileSnapshot.deleteMany({ where: { id: { in: ids } } });
    return res.count;
  });
}
