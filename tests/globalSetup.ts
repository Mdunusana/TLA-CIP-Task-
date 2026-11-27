import { execSync } from "node:child_process";

// Make sure the separate test database (prisma/test.db) has the current
// schema. Non-destructive: each test file empties its own tables via
// resetDb() in tests/helpers.ts, so no reset of the database is needed.
export default function setup() {
  execSync("npx prisma db push --skip-generate", {
    env: { ...process.env, DATABASE_URL: "file:./test.db" },
    stdio: "pipe",
  });
}
