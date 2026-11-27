import type { Secret } from "../../secret.js";

/** What a Graph API HTTP call returns, before interpretation. */
export interface GraphResponse {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Thrown by a transport when no HTTP response arrived (DNS, reset, timeout). */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/**
 * The transport is the only thing that touches the token. A real transport
 * would send it as an Authorization header, never in the URL, because URLs
 * end up in proxy and access logs.
 */
export interface GraphTransport {
  get(path: string, params: Record<string, string>, token: Secret): Promise<GraphResponse>;
}

/** Profile fields as returned by Business Discovery. Every field may be absent. */
export interface IgProfile {
  id?: string;
  username?: string;
  name?: string;
  biography?: string;
  website?: string;
  followers_count?: number;
  follows_count?: number;
  media_count?: number;
  profile_picture_url?: string;
}

/** Highest of the X-App-Usage percentages (call_count, total_time, total_cputime). */
export interface Usage {
  pct: number;
  raw: Record<string, number>;
}

export type LookupResult =
  | { kind: "ok"; profile: IgProfile; usage: Usage | null }
  | { kind: "not_found"; usage: Usage | null }
  | { kind: "personal_account"; usage: Usage | null }
  | { kind: "rate_limited"; usage: Usage | null; detail: string }
  | { kind: "token_error"; detail: string }
  | { kind: "transient"; detail: string }
  | { kind: "error"; detail: string };

export interface InstagramLookupClient {
  lookup(handle: string): Promise<LookupResult>;
}
