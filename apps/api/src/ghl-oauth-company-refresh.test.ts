import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  COMPANY_OAUTH_REFRESH_LEAD_MS,
  companyAccessTokenNeedsScheduledRefresh
} from "./ghl-oauth-company-refresh.ts";

describe("company OAuth refresh window", () => {
  const now = new Date("2026-12-28T19:15:00.000Z");

  it("renews a Company token that expires inside the two-hour lead window", () => {
    const expiresAt = new Date(now.getTime() + COMPANY_OAUTH_REFRESH_LEAD_MS - 1);
    assert.equal(companyAccessTokenNeedsScheduledRefresh(expiresAt, now), true);
  });

  it("renews a Company token that is already expired", () => {
    const expiresAt = new Date(now.getTime() - 60_000);
    assert.equal(companyAccessTokenNeedsScheduledRefresh(expiresAt, now), true);
  });

  it("leaves a Company token alone while more than two hours remain", () => {
    const expiresAt = new Date(now.getTime() + COMPANY_OAUTH_REFRESH_LEAD_MS + 60_000);
    assert.equal(companyAccessTokenNeedsScheduledRefresh(expiresAt, now), false);
  });

  it("runs the Company refresh at the start of the existing 15-minute cron", () => {
    const source = readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8");
    const scheduled = source.slice(source.indexOf("async scheduled("));
    const refreshAt = scheduled.indexOf("refreshCompanyOAuthTokensDueSoon");
    const saasAt = scheduled.indexOf("syncMissingGhlSaasStripeCronBatch");
    assert.ok(refreshAt >= 0);
    assert.ok(saasAt > refreshAt);
  });
});
