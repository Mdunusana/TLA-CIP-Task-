// The only module that reads or writes private, per-organisation data
// (Shortlist, ShortlistEntry). Every query here filters on the organisationId
// the scope was built with. Callers never pass an organisationId per call, so
// a caller can't ask for another organisation's rows by passing the wrong id.
//
// Rule (checked by tests/tenant-boundary.test.ts): outside this file, no code
// touches db.shortlist or db.shortlistEntry. Discover reads public data and
// then asks this scope for "my notes on these creators".

import type { Db } from "../db.js";

export class NotFoundError extends Error {
  constructor(what: string) {
    super(`${what} not found`);
    this.name = "NotFoundError";
  }
}

export interface MyShortlistNote {
  shortlistId: string;
  shortlistName: string;
  note: string | null;
}

export interface OrgScope {
  readonly organisationId: string;
  createShortlist(name: string): Promise<{ id: string; name: string }>;
  /** Returns this organisation's shortlist with that name, creating it if needed. */
  findOrCreateShortlist(name: string): Promise<{ id: string; name: string }>;
  addToShortlist(shortlistId: string, creatorId: string, note?: string): Promise<void>;
  notesForCreators(creatorIds: string[]): Promise<Map<string, MyShortlistNote[]>>;
}

export async function forOrg(db: Db, organisationId: string): Promise<OrgScope> {
  if (!organisationId) throw new NotFoundError("organisation");
  const org = await db.organisation.findUnique({ where: { id: organisationId } });
  if (!org) throw new NotFoundError("organisation");

  return {
    organisationId,

    async createShortlist(name) {
      const sl = await db.shortlist.create({ data: { organisationId, name } });
      return { id: sl.id, name: sl.name };
    },

    async findOrCreateShortlist(name) {
      const found = await db.shortlist.findFirst({ where: { organisationId, name } });
      if (found) return { id: found.id, name: found.name };
      const sl = await db.shortlist.create({ data: { organisationId, name } });
      return { id: sl.id, name: sl.name };
    },

    async addToShortlist(shortlistId, creatorId, note) {
      // Same error for "doesn't exist" and "belongs to someone else", so the
      // response doesn't reveal that another organisation's shortlist exists.
      const sl = await db.shortlist.findFirst({ where: { id: shortlistId, organisationId } });
      if (!sl) throw new NotFoundError("shortlist");
      const creator = await db.creator.findUnique({ where: { id: creatorId }, select: { id: true } });
      if (!creator) throw new NotFoundError("creator");
      await db.shortlistEntry.upsert({
        where: { shortlistId_creatorId: { shortlistId, creatorId } },
        create: { organisationId, shortlistId, creatorId, note: note ?? null },
        update: { note: note ?? null },
      });
    },

    async notesForCreators(creatorIds) {
      const out = new Map<string, MyShortlistNote[]>();
      if (creatorIds.length === 0) return out;
      const rows = await db.shortlistEntry.findMany({
        // Both the entry and its parent shortlist must belong to this org.
        where: { organisationId, creatorId: { in: creatorIds }, shortlist: { organisationId } },
        select: { creatorId: true, note: true, shortlist: { select: { id: true, name: true } } },
        orderBy: { createdAt: "asc" },
      });
      for (const r of rows) {
        const list = out.get(r.creatorId) ?? [];
        list.push({ shortlistId: r.shortlist.id, shortlistName: r.shortlist.name, note: r.note });
        out.set(r.creatorId, list);
      }
      return out;
    },
  };
}
