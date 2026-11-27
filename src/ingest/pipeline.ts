// Ingestion run: validated CSV rows -> Business Discovery -> dated snapshots.
//
// Rules:
//   * Handles are processed one at a time, at most `limit` per run.
//   * Already observed today, or suppressed by a deletion request -> skipped,
//     no API call.
//   * Network failures are retried with exponential back-off, capped at
//     `maxRetries`. After `maxConsecutiveFailures` handles in a row fail, the
//     run stops: the network is down and further calls are wasted.
//   * Token error -> stop at once. Retrying an expired token cannot succeed.
//   * Rate-limit response -> stop. Usage >= hardUsagePct -> stop.
//     Usage >= softUsagePct -> pause before the next call.
//   * The token is never logged. Every log line goes through a redacting
//     logger as a second line of defence.

import type { Db } from "../db.js";
import { utcDay, type Platform } from "../domain.js";
import { isSuppressed } from "../deletion.js";
import { redactingLogger, type Logger } from "../logger.js";
import type { Secret } from "../secret.js";
import type { ValidRow } from "./csv.js";
import type { InstagramLookupClient, LookupResult, Usage } from "./instagram/types.js";
import { ensureAccount, saveSnapshot } from "./store.js";

export type StopReason =
  | "completed"
  | "limit_reached"
  | "token_error"
  | "rate_limited"
  | "usage_high"
  | "network_unavailable";

export interface RunOptions {
  limit: number;
  inputFile?: string;
  maxRetries?: number;
  baseBackoffMs?: number;
  softUsagePct?: number;
  hardUsagePct?: number;
  softUsagePauseMs?: number;
  maxConsecutiveFailures?: number;
  logger: Logger;
  /** Secrets to scrub from any log line. */
  secrets?: Secret[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

export interface RunSummary {
  runId: string;
  inputRows: number;
  attempted: number;
  saved: number;
  unavailable: number;
  failed: number;
  skippedFresh: number;
  skippedSuppressed: number;
  notAttempted: number;
  /** Handles still waiting for a future run (not attempted, failed, or beyond the limit). */
  remaining: number;
  lastUsagePct: number | null;
  stopReason: StopReason;
  stopDetail: string | null;
}

const PLATFORM: Platform = "instagram";
const SOURCE = "ig_business_discovery" as const;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function runIngestion(
  db: Db,
  client: InstagramLookupClient,
  rows: ValidRow[],
  opts: RunOptions,
): Promise<RunSummary> {
  const maxRetries = opts.maxRetries ?? 2;
  const baseBackoffMs = opts.baseBackoffMs ?? 1_000;
  const softUsagePct = opts.softUsagePct ?? 75;
  const hardUsagePct = opts.hardUsagePct ?? 90;
  const softUsagePauseMs = opts.softUsagePauseMs ?? 30_000;
  const maxConsecutiveFailures = opts.maxConsecutiveFailures ?? 3;
  const sleep = opts.sleep ?? realSleep;
  const now = opts.now ?? (() => new Date());
  const log = redactingLogger(opts.logger, opts.secrets ?? []);
  // Upstream error text can echo the token. Scrub before anything is stored.
  const scrub = (t: string) => (opts.secrets ?? []).reduce((acc, sec) => sec.scrub(acc), t);

  const run = await db.ingestionRun.create({
    data: { source: SOURCE, inputFile: opts.inputFile ?? null, limit: opts.limit, startedAt: now() },
  });

  const s: RunSummary = {
    runId: run.id,
    inputRows: rows.length,
    attempted: 0,
    saved: 0,
    unavailable: 0,
    failed: 0,
    skippedFresh: 0,
    skippedSuppressed: 0,
    notAttempted: 0,
    remaining: 0,
    lastUsagePct: null,
    stopReason: "completed",
    stopDetail: null,
  };

  const recordItem = (handle: string, outcome: string, attempts: number, detail?: string) =>
    db.ingestionRunItem.create({
      data: { runId: run.id, platform: PLATFORM, handle, outcome, attempts, detail: detail ? scrub(detail) : null },
    });

  // 1. Build the queue without calling the API.
  const today = utcDay(now());
  const queue: ValidRow[] = [];
  for (const row of rows) {
    if (await isSuppressed(db, PLATFORM, row.handle)) {
      s.skippedSuppressed++;
      await recordItem(row.handle, "suppressed", 0);
      continue;
    }
    const fresh = await db.profileSnapshot.findFirst({
      where: { source: SOURCE, observedOn: today, account: { platform: PLATFORM, handle: row.handle } },
      select: { id: true },
    });
    if (fresh) {
      s.skippedFresh++;
      continue;
    }
    queue.push(row);
  }

  const batch = queue.slice(0, opts.limit);
  const beyondLimit = queue.length - batch.length;
  log.info(`Run ${run.id}: ${rows.length} valid rows, ${queue.length} pending, processing ${batch.length}`);

  // 2. Process the batch.
  let consecutiveFailures = 0;
  let stop: { reason: StopReason; detail: string } | null = null;

  for (let i = 0; i < batch.length; i++) {
    const row = batch[i];
    if (stop) {
      s.notAttempted++;
      await recordItem(row.handle, "not_attempted", 0, `run stopped: ${stop.reason}`);
      continue;
    }

    let attempts = 0;
    let result: LookupResult;
    for (;;) {
      attempts++;
      result = await client.lookup(row.handle);
      if (result.kind !== "transient" || attempts > maxRetries) break;
      const wait = baseBackoffMs * 2 ** (attempts - 1);
      log.warn(`@${row.handle}: ${result.detail}; retry ${attempts}/${maxRetries} in ${wait}ms`);
      await sleep(wait);
    }
    s.attempted++;

    const usage: Usage | null = "usage" in result ? result.usage : null;
    if (usage) s.lastUsagePct = usage.pct;
    const observedAt = now();

    switch (result.kind) {
      case "ok":
      case "not_found":
      case "personal_account": {
        const status = result.kind === "ok" ? "ok" : result.kind;
        const { accountId } = await ensureAccount(
          db,
          { platform: PLATFORM, handle: row.handle, market: row.market, topics: row.topics, firstSource: `csv_import:${opts.inputFile ?? "unknown"}` },
          log,
        );
        await saveSnapshot(db, {
          accountId,
          source: SOURCE,
          status,
          observedAt,
          profile: result.kind === "ok" ? result.profile : undefined,
          runId: run.id,
        });
        if (status === "ok") s.saved++;
        else s.unavailable++;
        await recordItem(row.handle, result.kind === "ok" ? "saved" : status, attempts);
        consecutiveFailures = 0;
        log.info(`@${row.handle}: ${status}${usage ? ` (usage ${usage.pct}%)` : ""}`);
        break;
      }
      case "transient":
      case "error": {
        s.failed++;
        consecutiveFailures++;
        await recordItem(row.handle, "failed_transient", attempts, result.detail);
        log.warn(`@${row.handle}: failed after ${attempts} attempt(s): ${result.detail}`);
        if (result.kind === "transient" && consecutiveFailures >= maxConsecutiveFailures) {
          stop = { reason: "network_unavailable", detail: `${consecutiveFailures} handles in a row failed with network errors` };
        }
        break;
      }
      case "rate_limited": {
        s.failed++;
        await recordItem(row.handle, "rate_limited", attempts, result.detail);
        stop = { reason: "rate_limited", detail: `${result.detail}${usage ? ` (usage ${usage.pct}%)` : ""}` };
        break;
      }
      case "token_error": {
        s.failed++;
        await recordItem(row.handle, "token_error", attempts, result.detail);
        stop = { reason: "token_error", detail: `${result.detail.replace(/\.$/, "")}. Refresh the access token, then re-run; completed handles will be skipped.` };
        break;
      }
    }

    if (stop) {
      log.error(`Stopping run: ${stop.reason}: ${stop.detail}`);
      continue;
    }

    // 3. Usage checks after every response.
    if (usage && usage.pct >= hardUsagePct) {
      stop = { reason: "usage_high", detail: `usage ${usage.pct}% >= ${hardUsagePct}% limit` };
      log.error(`Stopping run: ${stop.detail}`);
    } else if (usage && usage.pct >= softUsagePct && i < batch.length - 1) {
      log.warn(`Usage ${usage.pct}% >= ${softUsagePct}%; pausing ${softUsagePauseMs}ms`);
      await sleep(softUsagePauseMs);
    }
  }

  if (stop) {
    s.stopReason = stop.reason;
    s.stopDetail = scrub(stop.detail);
  } else if (beyondLimit > 0) {
    s.stopReason = "limit_reached";
    s.stopDetail = `${beyondLimit} handle(s) left for the next run`;
  }
  s.remaining = beyondLimit + s.notAttempted + s.failed;

  await db.ingestionRun.update({
    where: { id: run.id },
    data: {
      finishedAt: now(),
      attempted: s.attempted,
      saved: s.saved,
      unavailable: s.unavailable,
      failed: s.failed,
      skipped: s.skippedFresh + s.skippedSuppressed,
      stopReason: s.stopReason,
      stopDetail: s.stopDetail,
    },
  });

  return s;
}

export function formatSummary(s: RunSummary, rejected: number): string {
  const lines = [
    "",
    "=== Ingestion summary ===",
    `run id            ${s.runId}`,
    `rejected rows     ${rejected}   (invalid CSV rows, no calls made)`,
    `valid rows        ${s.inputRows}`,
    `skipped           ${s.skippedFresh} already observed today, ${s.skippedSuppressed} suppressed (deletion requests)`,
    `attempted         ${s.attempted}`,
    `saved             ${s.saved}`,
    `unavailable       ${s.unavailable}   (not found / personal account; saved as status snapshots)`,
    `failed            ${s.failed}`,
    `not attempted     ${s.notAttempted}`,
    `left for next run ${s.remaining}`,
    `last usage        ${s.lastUsagePct === null ? "unknown" : `${s.lastUsagePct}%`}`,
    `stopped because   ${s.stopReason}${s.stopDetail ? `: ${s.stopDetail}` : ""}`,
  ];
  return lines.join("\n");
}
