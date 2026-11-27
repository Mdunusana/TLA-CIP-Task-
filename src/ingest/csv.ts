// Reads the controlled CSV import and validates every row *before* any API
// call is made. Invalid rows are returned with a reason and never reach the
// client.
//
// Expected header: handle,market[,topics]
//   handle  Instagram username, with or without "@"
//   market  ZA or KE
//   topics  optional, ";"-separated TLA-assigned tags, e.g. "food;travel"

import { isMarket, type Market } from "../domain.js";

export interface ValidRow {
  line: number;
  handle: string;
  market: Market;
  topics: string[];
}

export interface RejectedRow {
  line: number;
  raw: string;
  reason: string;
}

export interface ParsedCsv {
  valid: ValidRow[];
  rejected: RejectedRow[];
}

// Instagram usernames: letters, digits, "." and "_", max 30 chars, no leading
// or trailing dot, no "..". This is a sanity filter, not a guarantee that the
// account exists - the API decides that.
const IG_HANDLE = /^(?!\.)(?!.*\.\.)(?!.*\.$)[a-z0-9._]{1,30}$/;
const TOPIC = /^[a-z0-9-]{2,30}$/;

export function normaliseHandle(raw: string): string {
  return raw.trim().replace(/^@/, "").toLowerCase();
}

/** Minimal RFC 4180-style splitter: handles quoted fields and "" escapes. */
export function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      out.push(cur);
      cur = "";
    } else cur += c;
  }
  out.push(cur);
  return out;
}

export function parseHandlesCsv(text: string): ParsedCsv {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  const header = splitCsvLine(lines[0] ?? "").map((h) => h.trim().toLowerCase());
  const hi = header.indexOf("handle");
  const mi = header.indexOf("market");
  const ti = header.indexOf("topics");
  if (hi === -1 || mi === -1) {
    throw new Error(`CSV header must include "handle" and "market" (got: ${header.join(",")})`);
  }

  const valid: ValidRow[] = [];
  const rejected: RejectedRow[] = [];
  const seen = new Map<string, number>();

  for (let i = 1; i < lines.length; i++) {
    const raw = lines[i];
    const line = i + 1;
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;

    const cells = splitCsvLine(raw);
    const reject = (reason: string) => rejected.push({ line, raw, reason });

    const rawHandle = cells[hi] ?? "";
    const handle = normaliseHandle(rawHandle);
    const market = (cells[mi] ?? "").trim().toUpperCase();

    if (!handle) { reject("missing handle"); continue; }
    if (rawHandle.includes("/") || rawHandle.includes("http")) { reject("handle looks like a URL; give the username only"); continue; }
    if (!IG_HANDLE.test(handle)) { reject(`invalid Instagram handle "${handle}"`); continue; }
    if (!market) { reject("missing market"); continue; }
    if (!isMarket(market)) { reject(`market must be ZA or KE (got "${market}")`); continue; }

    const topicCell = ti === -1 ? "" : (cells[ti] ?? "");
    const topics = topicCell.split(";").map((t) => t.trim().toLowerCase()).filter(Boolean);
    const badTopic = topics.find((t) => !TOPIC.test(t));
    if (badTopic) { reject(`invalid topic "${badTopic}"`); continue; }

    const firstLine = seen.get(handle);
    if (firstLine !== undefined) { reject(`duplicate of line ${firstLine}`); continue; }
    seen.set(handle, line);

    valid.push({ line, handle, market, topics: [...new Set(topics)] });
  }

  return { valid, rejected };
}
