// Business Discovery client: one Graph call per handle, interpreted into a
// LookupResult. The pipeline never sees raw HTTP.

import type { Secret } from "../../secret.js";
import {
  FIXTURE_NOT_FOUND,
  FIXTURE_PERSONAL_ACCOUNT,
  RATE_LIMIT_CODES,
  TOKEN_ERROR_CODES,
} from "./graphErrors.js";
import {
  NetworkError,
  type GraphResponse,
  type GraphTransport,
  type InstagramLookupClient,
  type IgProfile,
  type LookupResult,
  type Usage,
} from "./types.js";

export const PROFILE_FIELDS = [
  "id",
  "username",
  "name",
  "biography",
  "website",
  "followers_count",
  "follows_count",
  "media_count",
  "profile_picture_url",
].join(",");

export function parseUsage(headers: Record<string, string>): Usage | null {
  const header = headers["x-app-usage"];
  if (!header) return null;
  try {
    const raw = JSON.parse(header) as Record<string, number>;
    const values = Object.values(raw).filter((v) => typeof v === "number");
    if (values.length === 0) return null;
    return { pct: Math.max(...values), raw };
  } catch {
    return null;
  }
}

interface GraphErrorBody {
  error?: { code?: number; error_subcode?: number; message?: string; type?: string };
}

export function classify(res: GraphResponse): LookupResult {
  const usage = parseUsage(res.headers);
  const err = (res.body as GraphErrorBody | null)?.error;

  if (res.status >= 200 && res.status < 300 && !err) {
    const profile = (res.body as { business_discovery?: IgProfile })?.business_discovery;
    if (!profile) return { kind: "error", detail: "200 response without business_discovery" };
    return { kind: "ok", profile, usage };
  }

  const code = err?.code;
  const sub = err?.error_subcode;
  const detail = `HTTP ${res.status} code=${code ?? "?"} subcode=${sub ?? "?"}: ${err?.message ?? "no message"}`;

  if (code !== undefined && TOKEN_ERROR_CODES.has(code)) return { kind: "token_error", detail };
  if (code !== undefined && RATE_LIMIT_CODES.has(code)) return { kind: "rate_limited", usage, detail };
  if (res.status === 429) return { kind: "rate_limited", usage, detail };
  if (code === FIXTURE_NOT_FOUND.code && sub === FIXTURE_NOT_FOUND.subcode) return { kind: "not_found", usage };
  if (code === FIXTURE_PERSONAL_ACCOUNT.code && sub === FIXTURE_PERSONAL_ACCOUNT.subcode) {
    return { kind: "personal_account", usage };
  }
  if (res.status >= 500) return { kind: "transient", detail };
  return { kind: "error", detail };
}

export class BusinessDiscoveryClient implements InstagramLookupClient {
  constructor(
    private readonly transport: GraphTransport,
    private readonly igUserId: string,
    private readonly token: Secret,
  ) {}

  async lookup(handle: string): Promise<LookupResult> {
    try {
      const res = await this.transport.get(
        `/${this.igUserId}`,
        { fields: `business_discovery.username(${handle}){${PROFILE_FIELDS}}` },
        this.token,
      );
      return classify(res);
    } catch (e) {
      if (e instanceof NetworkError) return { kind: "transient", detail: e.message };
      throw e;
    }
  }
}
