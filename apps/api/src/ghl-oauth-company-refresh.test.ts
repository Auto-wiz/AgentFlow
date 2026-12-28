import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  COMPANY_OAUTH_ALERT_MAX_EXPIRED_MS,
  COMPANY_OAUTH_REFRESH_LEAD_MS,
  companyAccessTokenIsUsable,
  companyAccessTokenNeedsScheduledRefresh,
  companyOAuthRefreshFailureShouldAlert,
  formatCompanyOAuthRefreshFailureMessage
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

  it("treats a Company token inside the one-minute skew as expired", () => {
    assert.equal(companyAccessTokenIsUsable(new Date(now.getTime() + 30_000), now), false);
    assert.equal(companyAccessTokenIsUsable(new Date(now.getTime() + 120_000), now), true);
  });

  it("alerts only while the Company token expired recently", () => {
    assert.equal(companyOAuthRefreshFailureShouldAlert(new Date(now.getTime() + 60_000), now), true);
    assert.equal(
      companyOAuthRefreshFailureShouldAlert(new Date(now.getTime() - COMPANY_OAUTH_ALERT_MAX_EXPIRED_MS - 1), now),
      false
    );
  });

  it("writes the refresh failure alert in English without token material", () => {
    const message = formatCompanyOAuthRefreshFailureMessage({
      companyId: "e0Z1AzINaqYtX9mJe2m8",
      expiresAt: new Date("2026-12-28T19:08:00.000Z"),
      reason: "HighLevel rejected the refresh"
    });
    assert.match(message, /HighLevel agency OAuth refresh failed/);
    assert.match(message, /e0Z1AzINaqYtX9mJe2m8/);
    assert.doesNotMatch(message, /refresh_token|access_token|Bearer /);
  });

  it("keeps Company refresh on one locked path and leaves a valid token alone", () => {
    const source = readFileSync(fileURLToPath(new URL("./ghl-oauth-location-token.ts", import.meta.url)), "utf8");
    assert.match(source, /companyRefreshFlights/);
    assert.match(source, /eq\(ghlOAuthInstallations\.refreshToken, refreshToken\)/);
    assert.match(source, /releaseOrderTransactionBackoff/);
    assert.match(source, /fallbackUserType: false/);
    const locationRefresh = source.slice(
      source.indexOf("export async function refreshOAuthAccessTokensForLocation"),
      source.indexOf("export async function refreshOAuthAccessTokensForCompany")
    );
    assert.match(locationRefresh, /"if-expired"/);
    assert.doesNotMatch(locationRefresh, /getRecentCompanyOAuthInstallations/);
    const companyReader = source.slice(source.indexOf("export async function getCompanyAccessTokensForGhlLocation"));
    assert.match(companyReader, /shouldRefreshCompanyTokens = canRefresh && tokenCandidates\.size === 0/);
  });
});
