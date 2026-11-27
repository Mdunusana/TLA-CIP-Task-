// Request handler for the Discover API (node:http, no framework).
//
//   GET /api/discover?market=ZA&platform=instagram&minFollowers=1000&maxFollowers=50000&topic=food&page=1&pageSize=20
//   GET /api/discover/export.csv?<same filters, no paging>
//
// Organisation: taken from the `x-org-id` header. This stands in for the
// session lookup the real Next.js app already does. In production the org id
// must come from the authenticated session, never from a header the client
// controls.

import { type IncomingMessage, type ServerResponse } from "node:http";
import type { Db } from "./db.js";
import { discover, exportDiscoverCsv, parseDiscoverFilters, ValidationError } from "./discover/discover.js";
import { forOrg, NotFoundError } from "./tenant/scoped.js";

function send(res: ServerResponse, status: number, body: unknown, type = "application/json") {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(type === "application/json" ? JSON.stringify(body, null, 2) : String(body));
}

export function makeHandler(db: Db) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
      if (url.pathname !== "/api/discover" && url.pathname !== "/api/discover/export.csv") {
        return send(res, 404, { error: "not found" });
      }

      const orgId = req.headers["x-org-id"];
      if (typeof orgId !== "string" || !orgId) return send(res, 401, { error: "x-org-id header required" });
      const scope = await forOrg(db, orgId);
      const filters = parseDiscoverFilters(url.searchParams);

      if (url.pathname.endsWith("export.csv")) {
        const { page: _p, pageSize: _s, ...rest } = filters;
        const csv = await exportDiscoverCsv(db, scope, rest);
        res.writeHead(200, {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="discover-export.csv"',
          "cache-control": "no-store",
        });
        return res.end(csv);
      }
      return send(res, 200, await discover(db, scope, filters));
    } catch (e) {
      if (e instanceof ValidationError) return send(res, 400, { error: e.message });
      if (e instanceof NotFoundError) return send(res, 403, { error: "unknown organisation" });
      console.error("Unhandled error", e instanceof Error ? e.message : e);
      return send(res, 500, { error: "internal error" });
    }
  };
}

