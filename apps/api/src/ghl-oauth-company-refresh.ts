/** Refresh a Company access token once it is inside this window, before HighLevel rejects it. */
export const COMPANY_OAUTH_REFRESH_LEAD_MS = 2 * 60 * 60 * 1000;

export function companyAccessTokenNeedsScheduledRefresh(
  expiresAt: Date | null | undefined,
  now = new Date(),
  leadMs = COMPANY_OAUTH_REFRESH_LEAD_MS
) {
  if (!expiresAt) return true;
  return expiresAt.getTime() <= now.getTime() + leadMs;
}
