import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("DB suite gate", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails in CI when TEST_DATABASE_URL is missing", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("TEST_DATABASE_URL", "");
    await expect(import("./db-suite")).rejects.toThrow("TEST_DATABASE_URL is not set in CI");
  });

  it.each([
    { ci: "", url: "" },
    { ci: "true", url: "postgres://finance:finance@localhost:5436/postgres" },
  ])("loads with CI=$ci and TEST_DATABASE_URL=$url", async ({ ci, url }) => {
    vi.stubEnv("CI", ci);
    vi.stubEnv("TEST_DATABASE_URL", url);
    expect((await import("./db-suite")).ADMIN_URL).toBe(url);
  });
});
