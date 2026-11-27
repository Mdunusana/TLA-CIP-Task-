// Idempotent writes for ingestion. Every write is keyed so that running the
// same CSV twice (or ten times) leaves the same rows:
//   Creator + PlatformAccount  keyed by (platform, handle)
//   ProfileSnapshot            keyed by (accountId, source, observedOn)
//   CreatorTopic               keyed by (creatorId, topic)

import type { Db } from "../db.js";
import { DAY_MS, retentionDays, utcDay, type Market, type Platform, type SnapshotStatus, type Source } from "../domain.js";
import type { IgProfile } from "./instagram/types.js";
import type { Logger } from "../logger.js";

export interface AccountRef {
  platform: Platform;
  handle: string;
  market: Market;
  topics: string[];
  firstSource: string;
}

/** Find or create the creator + account for a handle. Never duplicates. */
export async function ensureAccount(db: Db, ref: AccountRef, logger?: Logger): Promise<{ accountId: string; creatorId: string }> {
  const existing = await db.platformAccount.findUnique({
    where: { platform_handle: { platform: ref.platform, handle: ref.handle } },
    include: { creator: true },
  });

  if (existing) {
    if (existing.creator.market !== ref.market) {
      // Don't silently move a creator between markets on a CSV typo.
      logger?.warn(`@${ref.handle}: CSV says ${ref.market}, stored market is ${existing.creator.market}; keeping stored value`);
    }
    await addTopics(db, existing.creatorId, ref.topics);
    return { accountId: existing.id, creatorId: existing.creatorId };
  }

  const creator = await db.creator.create({
    data: {
      market: ref.market,
      firstSource: ref.firstSource,
      accounts: { create: { platform: ref.platform, handle: ref.handle } },
      topics: { create: ref.topics.map((topic) => ({ topic, source: "csv_import" })) },
    },
    include: { accounts: true },
  });
  return { accountId: creator.accounts[0].id, creatorId: creator.id };
}

async function addTopics(db: Db, creatorId: string, topics: string[]): Promise<void> {
  for (const topic of topics) {
    await db.creatorTopic.upsert({
      where: { creatorId_topic: { creatorId, topic } },
      create: { creatorId, topic, source: "csv_import" },
      update: {},
    });
  }
}

/** Keep only real numbers; anything else is unknown (null), never 0. */
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

export interface SnapshotInput {
  accountId: string;
  source: Source;
  status: SnapshotStatus;
  observedAt: Date;
  profile?: IgProfile;
  runId?: string;
}

/**
 * Upsert today's snapshot and, for a successful one, refresh the account's
 * denormalised "current" columns in the same transaction.
 */
export async function saveSnapshot(db: Db, s: SnapshotInput): Promise<string> {
  const p = s.profile ?? {};
  const fields = {
    status: s.status,
    observedAt: s.observedAt,
    followersCount: num(p.followers_count),
    followsCount: num(p.follows_count),
    mediaCount: num(p.media_count),
    name: str(p.name),
    biography: str(p.biography),
    website: str(p.website),
    profilePictureUrl: str(p.profile_picture_url),
    retainUntil: new Date(s.observedAt.getTime() + retentionDays(s.source, s.status) * DAY_MS),
    ingestionRunId: s.runId ?? null,
  };
  const observedOn = utcDay(s.observedAt);

  return db.$transaction(async (tx) => {
    const snap = await tx.profileSnapshot.upsert({
      where: { accountId_source_observedOn: { accountId: s.accountId, source: s.source, observedOn } },
      create: { accountId: s.accountId, source: s.source, observedOn, ...fields },
      update: fields,
    });

    await tx.platformAccount.update({
      where: { id: s.accountId },
      data:
        s.status === "ok"
          ? {
              status: "active",
              lastAttemptAt: s.observedAt,
              currentFollowers: fields.followersCount,
              currentObservedAt: s.observedAt,
              currentSource: s.source,
              currentSnapshotId: snap.id,
            }
          : { status: s.status, lastAttemptAt: s.observedAt },
    });
    return snap.id;
  });
}
