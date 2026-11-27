// Tenant-safe Discover.
//
// Two separate reads, merged in memory:
//   1. Public profile data (shared by every organisation). This query has no
//      relation path to shortlist entries at all: it selects explicit fields.
//   2. The caller's own notes, via OrgScope, which can only see its own rows.
//
// So a leak would need a bug in OrgScope itself, which is what the tests
// target.

import type { Db } from "../db.js";
import { csvRow } from "../csvWrite.js";
import { isMarket, isPlatform, type Market, type Platform } from "../domain.js";
import type { MyShortlistNote, OrgScope } from "../tenant/scoped.js";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export interface DiscoverFilters {
  market?: Market;
  platform?: Platform;
  minFollowers?: number;
  maxFollowers?: number;
  topic?: string;
  page: number;
  pageSize: number;
}

export const MAX_PAGE_SIZE = 100;

export interface DiscoverItem {
  creatorId: string;
  accountId: string;
  platform: string;
  handle: string;
  market: string;
  topics: string[];
  /** value is null when we have not observed it. Never defaulted to 0. */
  followers: { value: number | null; observedAt: string | null; source: string | null };
  myShortlists: MyShortlistNote[];
}

export interface DiscoverPage {
  items: DiscoverItem[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  /** Shown to users: a follower-range filter excludes unknown counts. */
  note: string | null;
}

function int(name: string, v: string | null | undefined): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  if (!/^\d+$/.test(v)) throw new ValidationError(`${name} must be a non-negative whole number`);
  return Number(v);
}

export function parseDiscoverFilters(q: URLSearchParams): DiscoverFilters {
  const market = q.get("market")?.toUpperCase() || undefined;
  if (market && !isMarket(market)) throw new ValidationError("market must be ZA or KE");
  const platform = q.get("platform")?.toLowerCase() || undefined;
  if (platform && !isPlatform(platform)) throw new ValidationError("platform must be instagram or youtube");
  const topic = q.get("topic")?.trim().toLowerCase() || undefined;
  if (topic && !/^[a-z0-9-]{2,30}$/.test(topic)) throw new ValidationError("topic is not valid");
  const minFollowers = int("minFollowers", q.get("minFollowers"));
  const maxFollowers = int("maxFollowers", q.get("maxFollowers"));
  if (minFollowers !== undefined && maxFollowers !== undefined && minFollowers > maxFollowers) {
    throw new ValidationError("minFollowers is greater than maxFollowers");
  }
  const page = int("page", q.get("page")) ?? 1;
  const pageSize = int("pageSize", q.get("pageSize")) ?? 20;
  if (page < 1) throw new ValidationError("page starts at 1");
  if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) throw new ValidationError(`pageSize must be 1-${MAX_PAGE_SIZE}`);
  return {
    market: market as Market | undefined,
    platform: platform as Platform | undefined,
    topic,
    minFollowers,
    maxFollowers,
    page,
    pageSize,
  };
}

export async function discover(db: Db, scope: OrgScope, f: DiscoverFilters): Promise<DiscoverPage> {
  const hasRange = f.minFollowers !== undefined || f.maxFollowers !== undefined;
  const where = {
    status: "active",
    ...(f.platform ? { platform: f.platform } : {}),
    // A range comparison never matches NULL, so unknown counts are excluded
    // from range searches rather than treated as 0.
    ...(hasRange ? { currentFollowers: { gte: f.minFollowers, lte: f.maxFollowers } } : {}),
    creator: {
      ...(f.market ? { market: f.market } : {}),
      ...(f.topic ? { topics: { some: { topic: f.topic } } } : {}),
    },
  };

  const [total, rows] = await Promise.all([
    db.platformAccount.count({ where }),
    db.platformAccount.findMany({
      where,
      orderBy: [{ currentFollowers: { sort: "desc", nulls: "last" } }, { id: "asc" }],
      skip: (f.page - 1) * f.pageSize,
      take: f.pageSize,
      select: {
        id: true,
        platform: true,
        handle: true,
        currentFollowers: true,
        currentObservedAt: true,
        currentSource: true,
        creator: { select: { id: true, market: true, topics: { select: { topic: true }, orderBy: { topic: "asc" } } } },
      },
    }),
  ]);

  const notes = await scope.notesForCreators(rows.map((r) => r.creator.id));

  return {
    items: rows.map((r) => ({
      creatorId: r.creator.id,
      accountId: r.id,
      platform: r.platform,
      handle: r.handle,
      market: r.creator.market,
      topics: r.creator.topics.map((t) => t.topic),
      followers: {
        value: r.currentFollowers,
        observedAt: r.currentObservedAt?.toISOString() ?? null,
        source: r.currentSource,
      },
      myShortlists: notes.get(r.creator.id) ?? [],
    })),
    page: f.page,
    pageSize: f.pageSize,
    total,
    totalPages: Math.ceil(total / f.pageSize),
    note: hasRange ? "Creators with an unknown follower count are not included in follower-range results." : null,
  };
}

export const EXPORT_COLUMNS = [
  "platform",
  "handle",
  "market",
  "topics",
  "followers",
  "followers_observed_at",
  "followers_source",
  "my_shortlists",
  "my_notes",
];

/** CSV export of every page for the current filters. Same tenant scope. */
export async function exportDiscoverCsv(db: Db, scope: OrgScope, f: Omit<DiscoverFilters, "page" | "pageSize">): Promise<string> {
  const lines = [EXPORT_COLUMNS.join(",")];
  for (let page = 1; ; page++) {
    const res = await discover(db, scope, { ...f, page, pageSize: MAX_PAGE_SIZE });
    for (const it of res.items) {
      lines.push(
        csvRow([
          it.platform,
          it.handle,
          it.market,
          it.topics.join(";"),
          it.followers.value, // null -> empty cell
          it.followers.observedAt,
          it.followers.source,
          it.myShortlists.map((s) => s.shortlistName).join(";"),
          it.myShortlists.map((s) => s.note ?? "").filter(Boolean).join(" | "),
        ]),
      );
    }
    if (page >= res.totalPages) break;
  }
  return lines.join("\n") + "\n";
}
