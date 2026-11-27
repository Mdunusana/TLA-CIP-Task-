// Hand-written fixture standing in for graph.facebook.com. No network, no real
// accounts. Behaviour is chosen by handle prefix so the sample CSV can show
// every case:
//
//   notfound_*     account does not exist
//   personal_*     exists but is a personal (not business/creator) account
//   flaky_*        network failure on the first 2 calls, then succeeds
//   down_*         network failure every time
//   ratelimit_*    rate-limit error, usage reported at 100%
//   expired_*      token rejected (code 190), simulating expiry mid-run
//   nofollowers_*  success, but followers_count is omitted (must stay unknown)
//   anything else  success with a synthetic profile derived from the handle
//
// It also counts calls against `callBudget` and reports X-App-Usage, so a run
// pushes usage up and the pipeline's back-off logic is exercised for real.

import type { Secret } from "../../secret.js";
import { FIXTURE_NOT_FOUND, FIXTURE_PERSONAL_ACCOUNT } from "./graphErrors.js";
import { NetworkError, type GraphResponse, type GraphTransport, type IgProfile } from "./types.js";

export interface FakeTransportOptions {
  /** Calls allowed per window; usage% = calls / budget. Default 200. */
  callBudget?: number;
  /** Return a token error from this call number onwards (1-based). */
  expireTokenAfterCalls?: number;
  /** Calls already used in this window, for testing high-usage behaviour. */
  initialCalls?: number;
}

/** Small deterministic hash so the same handle always yields the same profile. */
function seed(s: string): number {
  let h = 2166136261;
  for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
}

export function syntheticProfile(handle: string): IgProfile {
  const n = seed(handle);
  const p: IgProfile = {
    id: `17841${String(n).padStart(10, "0")}`,
    username: handle,
    name: handle.replace(/[._]/g, " "),
    biography: `Synthetic test profile for ${handle}. Not a real person.`,
    followers_count: 800 + (n % 450_000),
    follows_count: 50 + (n % 2_000),
    media_count: 10 + (n % 1_500),
    profile_picture_url: `https://example.invalid/avatars/${handle}.jpg`,
  };
  // Some accounts don't list a website; that must surface as missing.
  if (n % 3 !== 0) p.website = `https://example.invalid/${handle}`;
  return p;
}

export class FakeGraphTransport implements GraphTransport {
  calls: number;
  readonly requests: { path: string; params: Record<string, string> }[] = [];
  private readonly attemptsByHandle = new Map<string, number>();
  private readonly budget: number;

  constructor(private readonly opts: FakeTransportOptions = {}) {
    this.budget = opts.callBudget ?? 200;
    this.calls = opts.initialCalls ?? 0;
  }

  private usageHeader(): Record<string, string> {
    const pct = Math.min(100, Math.round((this.calls / this.budget) * 100));
    return {
      "x-app-usage": JSON.stringify({
        call_count: pct,
        total_time: Math.round(pct * 0.6),
        total_cputime: Math.round(pct * 0.5),
      }),
    };
  }

  private error(status: number, code: number, subcode: number | undefined, message: string): GraphResponse {
    return {
      status,
      headers: this.usageHeader(),
      body: {
        error: { message, type: "OAuthException", code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: "FAKE" },
      },
    };
  }

  async get(path: string, params: Record<string, string>, token: Secret): Promise<GraphResponse> {
    this.requests.push({ path, params });
    const handle = /business_discovery\.username\(([^)]+)\)/.exec(params.fields ?? "")?.[1] ?? "";
    const attempt = (this.attemptsByHandle.get(handle) ?? 0) + 1;
    this.attemptsByHandle.set(handle, attempt);

    // Network failures happen before the server counts the call.
    if (handle.startsWith("down_")) throw new NetworkError("ECONNRESET (fixture)");
    if (handle.startsWith("flaky_") && attempt <= 2) throw new NetworkError("ETIMEDOUT (fixture)");

    this.calls++;

    // Real error bodies can echo request details. The fixture echoes the token
    // on purpose so the tests can prove the pipeline scrubs it from logs.
    const tokenExpired =
      token.reveal() === "expired" ||
      handle.startsWith("expired_") ||
      (this.opts.expireTokenAfterCalls !== undefined && this.calls >= this.opts.expireTokenAfterCalls);
    if (tokenExpired) {
      return this.error(400, 190, 463, `Error validating access token ${token.reveal()}: Session has expired.`);
    }

    if (handle.startsWith("ratelimit_") || this.calls > this.budget) {
      this.calls = Math.max(this.calls, this.budget);
      return this.error(400, 4, undefined, "Application request limit reached");
    }
    if (handle.startsWith("notfound_")) {
      return this.error(400, FIXTURE_NOT_FOUND.code, FIXTURE_NOT_FOUND.subcode, "Invalid user id (fixture)");
    }
    if (handle.startsWith("personal_")) {
      return this.error(
        400,
        FIXTURE_PERSONAL_ACCOUNT.code,
        FIXTURE_PERSONAL_ACCOUNT.subcode,
        "Not a business or creator account (fixture)",
      );
    }

    const profile = syntheticProfile(handle);
    if (handle.startsWith("nofollowers_")) delete profile.followers_count;
    return { status: 200, headers: this.usageHeader(), body: { business_discovery: profile, id: path.slice(1) } };
  }
}
