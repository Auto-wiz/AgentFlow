/** Refresh a Company access token once it is inside this window, before HighLevel rejects it. */
export const COMPANY_OAUTH_REFRESH_LEAD_MS = 2 * 60 * 60 * 1000;
/** Access tokens inside this margin are treated as expired, matching the read path. */
export const COMPANY_OAUTH_EXPIRY_SKEW_MS = 60_000;
/** Installs expired longer than this stay in logs and do not page Slack every cron tick. */
export const COMPANY_OAUTH_ALERT_MAX_EXPIRED_MS = 7 * 24 * 60 * 60 * 1000;

export function companyAccessTokenNeedsScheduledRefresh(
  expiresAt: Date | null | undefined,
  now = new Date(),
  leadMs = COMPANY_OAUTH_REFRESH_LEAD_MS
) {
  if (!expiresAt) return true;
  return expiresAt.getTime() <= now.getTime() + leadMs;
}

export function companyAccessTokenIsUsable(
  expiresAt: Date | null | undefined,
  now = new Date(),
  skewMs = COMPANY_OAUTH_EXPIRY_SKEW_MS
) {
  if (!expiresAt) return true;
  return expiresAt.getTime() > now.getTime() + skewMs;
}

export function companyOAuthRefreshFailureShouldAlert(
  expiresAt: Date | null | undefined,
  now = new Date(),
  maxExpiredMs = COMPANY_OAUTH_ALERT_MAX_EXPIRED_MS
) {
  if (!expiresAt) return true;
  return expiresAt.getTime() >= now.getTime() - maxExpiredMs;
}

export function formatCompanyOAuthRefreshFailureMessage(input: {
  companyId: string | null | undefined;
  expiresAt: Date | null | undefined;
  reason: string;
}) {
  const companyId = input.companyId?.trim() || "unknown company";
  const expiresAt = input.expiresAt ? input.expiresAt.toISOString() : "unknown";
  const reason = input.reason.trim() || "refresh failed";
  return `HighLevel agency OAuth refresh failed for company ${companyId}. Access token expiry: ${expiresAt}. ${reason}. Location token minting and payment sync stay blocked until this refresh succeeds.`;
}
