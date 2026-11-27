// Shared vocabulary. SQLite has no native enums, so these unions are the
// single place where valid values are defined.

export const MARKETS = ["ZA", "KE"] as const;
export type Market = (typeof MARKETS)[number];

export const PLATFORMS = ["instagram", "youtube"] as const;
export type Platform = (typeof PLATFORMS)[number];

export const SOURCES = ["ig_business_discovery", "youtube_data_api", "csv_import", "consented"] as const;
export type Source = (typeof SOURCES)[number];

export type SnapshotStatus = "ok" | "not_found" | "personal_account";
export type AccountStatus = "pending" | "active" | "not_found" | "personal_account";

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How long a snapshot is kept, by source and status. These defaults are a
 * starting position for legal review, not legal advice:
 *  - YouTube API Services policy limits how long unauthorised API data may be
 *    stored without refresh (30 days at time of writing - re-check).
 *  - Instagram data: 90 days, refreshed by re-ingestion. Confirm against the
 *    Meta Platform Terms before pilot.
 *  - "Unavailable" results only need to live long enough to stop us
 *    re-calling the API every run.
 */
export function retentionDays(source: Source, status: SnapshotStatus): number {
  if (status !== "ok") return 30;
  if (source === "youtube_data_api") return 30;
  if (source === "consented") return 365;
  return 90;
}

export function utcDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function isMarket(v: string): v is Market {
  return (MARKETS as readonly string[]).includes(v);
}

export function isPlatform(v: string): v is Platform {
  return (PLATFORMS as readonly string[]).includes(v);
}
