// The gate of every *.db.test.ts suite: `describeDb` instead of `describe`,
// and ADMIN_URL as the maintenance connection to create the suite's own
// chanchito_test_* database from. Without TEST_DATABASE_URL the suites skip,
// except in CI, where importing this module fails the file: a lost variable
// must not pass as a green run. Same rule as apps/scrapers/tests/conftest.py.

import { describe } from "vitest";

/** A disposable PostgreSQL server; `make test-db` provides one. */
export const ADMIN_URL = process.env.TEST_DATABASE_URL;

if (!ADMIN_URL && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is not set in CI, so the DB tests would skip");
}

export const describeDb = describe.skipIf(!ADMIN_URL);
