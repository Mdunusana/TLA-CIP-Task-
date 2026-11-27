import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { parseHandlesCsv } from "../src/ingest/csv.js";
import { harness, resetDb } from "./helpers.js";

const sample = readFileSync("data/sample-handles.csv", "utf8");

describe("CSV validation", () => {
  beforeEach(resetDb);

  it("accepts the 30 valid sample rows and normalises handles", () => {
    const { valid } = parseHandlesCsv(sample);
    expect(valid).toHaveLength(30);
    expect(valid[0]).toMatchObject({ handle: "mzansi_kitchen_synth", market: "ZA", topics: ["food", "lifestyle"] });
  });

  it("rejects each invalid row with a reason", () => {
    const { rejected } = parseHandlesCsv(sample);
    const reasons = rejected.map((r) => r.reason);
    expect(reasons).toEqual([
      "handle looks like a URL; give the username only",
      'invalid Instagram handle "bad..double.dot_synth"',
      'invalid Instagram handle "this_handle_is_far_too_long_to_be_valid_synth"',
      'market must be ZA or KE (got "NG")',
      "missing handle",
      "missing market",
      "duplicate of line 4",
      'invalid topic "food & drink!"',
    ]);
  });

  it("rejects a file without the required header", () => {
    expect(() => parseHandlesCsv("username,country\nx,ZA")).toThrow(/handle.*market/);
  });

  it("makes no API call for any rejected row", async () => {
    const parsed = parseHandlesCsv(sample);
    const h = harness();
    await h.run(parsed.valid);
    const called = new Set(h.transport.requests.map((r) => /username\(([^)]+)\)/.exec(r.params.fields)![1]));
    // Exactly the valid handles were called: nothing from a rejected row.
    expect([...called].sort()).toEqual(parsed.valid.map((v) => v.handle).sort());
    for (const bad of ["valid_handle_bad_market_synth", "missing_market_synth", "bad_topic_synth", "bad..double.dot_synth"]) {
      expect(called.has(bad)).toBe(false);
    }
  });
});
