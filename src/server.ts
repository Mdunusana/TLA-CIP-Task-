// npm run serve  ->  http://localhost:3000/api/discover
import { createServer } from "node:http";
import { makeHandler } from "./api.js";
import { createDb } from "./db.js";

const db = createDb();
const port = Number(process.env.PORT ?? 3000);
createServer(makeHandler(db)).listen(port, () => {
  console.log(`Discover API on http://localhost:${port}/api/discover (send header x-org-id)`);
});
