import { agencies, ghlOAuthInstallations, ghlPaymentOrders, locations } from "@agentflow/db";
import type { AgentFlowDb } from "@agentflow/db";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";

import { ghlJwtScopeIncludesSaas, pickCompanyTypedAccessTokens } from "./ghl-access-token-claims.js";
import { pickFirstUsableGhlCompanyId, usableGhlCompanyId } from "./ghl-company-id.js";
import {
  companyAccessTokenIsUsable,
  companyAccessTokenNeedsScheduledRefresh,
  companyOAuthRefreshFailureShouldAlert,
  formatCompanyOAuthRefreshFailureMessage
} from "./ghl-oauth-company-refresh.js";

/** Bindings touched by OAuth token retrieval (compatible with Workers `Env` in index.ts). */
export type GhlOAuthTokenEnv = {
  GHL_API_BASE_URL?: string;
  GHL_API_TOKEN?: string;
};

/** Subset needed for oauth/token refresh_grant (matches Workers `Env` fields). */
export type GhlOAuthRefreshCredentialEnv = GhlOAuthTokenEnv & {
  GHL_CLIENT_ID?: string;
  GHL_CLIENT_SECRET?: string;
  GHL_OAUTH_USER_TYPE?: string;
  /** Slack workflow trigger. POST body is `{ "message": "..." }`. Leave unset to skip alerts. */
  SLACK_CHARGE_FAILURE_WEBHOOK_URL?: string;
};

function asRecord(value: unknown): Record<string, any> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, any>;
}

function stringOrNull(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === "string") {
    const t = value.trim();
    return t === "" ? null : t;
  }
  return String(value);
}

export function addSecondsToNow(seconds: number) {
  const safeSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  return new Date(Date.now() + safeSeconds * 1000);
}

async function exchangeLocationAccessTokenFromCompanyToken(
  env: GhlOAuthTokenEnv,
  params: {
    companyId: string;
    ghlLocationId: string;
    companyAccessToken: string;
  }
) {
  const baseUrl = env.GHL_API_BASE_URL ?? "https://services.leadconnectorhq.com";
  const requestBody = new URLSearchParams({
    companyId: params.companyId,
    locationId: params.ghlLocationId
  });

  try {
    const response = await fetch(`${baseUrl}/oauth/locationToken`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.companyAccessToken}`,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        Version: "2021-07-28"
      },
      body: requestBody.toString()
    });
    const raw = asRecord(await response.json().catch(() => ({}))) ?? {};
    if (!response.ok) {
      return null;
    }

    const accessToken = stringOrNull(raw.access_token ?? raw.accessToken);
    if (!accessToken) {
      return null;
    }

    return {
      accessToken,
      refreshToken: stringOrNull(raw.refresh_token ?? raw.refreshToken),
      tokenType: stringOrNull(raw.token_type ?? raw.tokenType) ?? "Bearer",
      expiresIn: Number(raw.expires_in ?? raw.expiresIn ?? 86400),
      scope: stringOrNull(raw.scope),
      userId: stringOrNull(raw.userId ?? raw.user_id),
      raw
    };
  } catch {
    return null;
  }
}

async function upsertLocationOAuthInstallationFromExchange(
  db: AgentFlowDb,
  params: {
    companyId: string;
    ghlLocationId: string;
    fallbackRefreshToken: string | null;
    token: {
      accessToken: string;
      refreshToken: string | null;
      tokenType: string;
      expiresIn: number;
      scope: string | null;
      userId: string | null;
      raw: Record<string, any>;
    };
  }
) {
  const now = new Date();
  let refreshToken = params.token.refreshToken ?? params.fallbackRefreshToken;
  if (!refreshToken) {
    const [existing] = await db
      .select({
        refreshToken: ghlOAuthInstallations.refreshToken
      })
      .from(ghlOAuthInstallations)
      .where(
        and(
          eq(ghlOAuthInstallations.companyId, params.companyId),
          eq(ghlOAuthInstallations.locationId, params.ghlLocationId),
          eq(ghlOAuthInstallations.userType, "Location")
        )
      )
      .limit(1);
    refreshToken = existing?.refreshToken ?? null;
  }
  if (!refreshToken) {
    return;
  }

  const values = {
    companyId: params.companyId,
    locationId: params.ghlLocationId,
    userId: params.token.userId,
    userType: "Location" as const,
    accessToken: params.token.accessToken,
    refreshToken,
    tokenType: params.token.tokenType,
    scope: params.token.scope,
    refreshTokenId: stringOrNull(
      params.token.raw.refreshTokenId ?? params.token.raw.refresh_token_id
    ),
    expiresAt: addSecondsToNow(params.token.expiresIn),
    raw: params.token.raw,
    updatedAt: now
  };

  await db
    .insert(ghlOAuthInstallations)
    .values(values)
    .onConflictDoUpdate({
      target: [
        ghlOAuthInstallations.companyId,
        ghlOAuthInstallations.locationId,
        ghlOAuthInstallations.userType
      ],
      set: values
    });
}

async function getCompanyOAuthInstallationsForLocationInternal(db: AgentFlowDb, ghlLocationId: string) {
  const readCompanyInstallations = async (companyId?: string | null) => {
    const filters = [eq(ghlOAuthInstallations.userType, "Company")];
    if (companyId) {
      filters.push(eq(ghlOAuthInstallations.companyId, companyId));
    }

    try {
      return await db
        .select({
          id: ghlOAuthInstallations.id,
          companyId: ghlOAuthInstallations.companyId,
          locationId: ghlOAuthInstallations.locationId,
          userType: ghlOAuthInstallations.userType,
          accessToken: ghlOAuthInstallations.accessToken,
          refreshToken: ghlOAuthInstallations.refreshToken,
          scope: ghlOAuthInstallations.scope,
          expiresAt: ghlOAuthInstallations.expiresAt,
          updatedAt: ghlOAuthInstallations.updatedAt
        })
        .from(ghlOAuthInstallations)
        .where(and(...filters))
        .orderBy(desc(ghlOAuthInstallations.updatedAt))
        .limit(5);
    } catch {
      return [];
    }
  };

  let locationWithAgency: { ghlAgencyId: string } | undefined;
  try {
    [locationWithAgency] = await db
      .select({
        ghlAgencyId: agencies.ghlAgencyId
      })
      .from(locations)
      .innerJoin(agencies, eq(locations.agencyId, agencies.id))
      .where(eq(locations.ghlLocationId, ghlLocationId))
      .limit(1);
  } catch {
    return [];
  }

  if (usableGhlCompanyId(locationWithAgency?.ghlAgencyId)) {
    const agencyCompanyInstallations = await readCompanyInstallations(locationWithAgency!.ghlAgencyId);
    if (agencyCompanyInstallations.length > 0) {
      return agencyCompanyInstallations;
    }
  }

  try {
    const [locationInstallation] = await db
      .select({
        companyId: ghlOAuthInstallations.companyId
      })
      .from(ghlOAuthInstallations)
      .where(eq(ghlOAuthInstallations.locationId, ghlLocationId))
      .orderBy(desc(ghlOAuthInstallations.updatedAt))
      .limit(1);

    if (locationInstallation?.companyId) {
      const inferredCompanyInstallations = await readCompanyInstallations(locationInstallation.companyId);
      if (inferredCompanyInstallations.length > 0) {
        return inferredCompanyInstallations;
      }
    }
  } catch {
    // Fall through to the newest Company token on file.
  }

  return readCompanyInstallations();
}

export function oauthInstallationScopeIncludesSaas(scope: string | null | undefined): boolean {
  const raw = scope?.trim().toLowerCase();
  if (!raw) return true;
  return raw.includes("saas/") || raw.includes("saas.");
}

export async function getCompanyOAuthScopeSnapshotForLocation(db: AgentFlowDb, ghlLocationId: string) {
  const rows = await getCompanyOAuthInstallationsForLocationInternal(db, ghlLocationId);
  if (rows[0]?.scope?.trim()) return rows[0].scope.trim();
  const recent = await getRecentCompanyOAuthInstallations(db, 3);
  for (const row of recent) {
    if (row.scope?.trim()) return row.scope.trim();
  }
  return null;
}

async function getRecentCompanyOAuthInstallations(db: AgentFlowDb, limit = 5) {
  const safeLimit = Math.max(1, Math.min(limit, 20));
  return db
    .select({
      id: ghlOAuthInstallations.id,
      companyId: ghlOAuthInstallations.companyId,
      locationId: ghlOAuthInstallations.locationId,
      userType: ghlOAuthInstallations.userType,
      accessToken: ghlOAuthInstallations.accessToken,
      refreshToken: ghlOAuthInstallations.refreshToken,
      scope: ghlOAuthInstallations.scope,
      expiresAt: ghlOAuthInstallations.expiresAt,
      updatedAt: ghlOAuthInstallations.updatedAt
    })
    .from(ghlOAuthInstallations)
    .where(eq(ghlOAuthInstallations.userType, "Company"))
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(safeLimit);
}

export function normalizeOAuthUserType(value: string | null) {
  const normalized = (value ?? "").trim().toLowerCase();
  if (normalized === "location") {
    return "Location";
  }
  return "Company";
}

export async function refreshGhlAccessTokenWithRefreshToken(
  env: GhlOAuthRefreshCredentialEnv,
  refreshToken: string,
  installationUserType: string | null,
  options?: { fallbackUserType?: boolean }
) {
  const clientId = env.GHL_CLIENT_ID?.trim();
  const clientSecret = env.GHL_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return null;
  }

  const baseUrl = env.GHL_API_BASE_URL ?? "https://services.leadconnectorhq.com";
  const configuredUserType = normalizeOAuthUserType(
    stringOrNull(installationUserType) ?? env.GHL_OAUTH_USER_TYPE ?? "Company"
  );
  const fallbackUserType = configuredUserType === "Company" ? "Location" : "Company";
  const userTypeAttempts =
    options?.fallbackUserType === false ? [configuredUserType] : [configuredUserType, fallbackUserType];
  let lastFailure: { status: number; userType: string; message: string | null } | null = null;

  for (const userType of userTypeAttempts) {
    const requestBody = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      user_type: userType
    });
    try {
      const response = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body: requestBody.toString()
      });
      const raw = asRecord(await response.json().catch(() => ({}))) ?? {};
      if (!response.ok) {
        lastFailure = {
          status: response.status,
          userType,
          message: ghlOAuthRefreshErrorMessage(raw)
        };
        continue;
      }
      const nextAccessToken = stringOrNull(raw.access_token ?? raw.accessToken);
      if (!nextAccessToken) {
        continue;
      }
      return {
        accessToken: nextAccessToken,
        refreshToken: stringOrNull(raw.refresh_token ?? raw.refreshToken) ?? refreshToken,
        expiresIn: Number(raw.expires_in ?? raw.expiresIn ?? 86400)
      };
    } catch (error) {
      lastFailure = {
        status: 0,
        userType,
        message: error instanceof Error ? error.message : "refresh_request_failed"
      };
      continue;
    }
  }

  if (lastFailure) {
    console.warn("[ghl.oauth.refresh.failed]", {
      userType: configuredUserType,
      status: lastFailure.status,
      attemptedUserType: lastFailure.userType,
      message: lastFailure.message
    });
  }

  return null;
}

function ghlOAuthRefreshErrorMessage(raw: Record<string, any>) {
  return (
    stringOrNull(raw.message) ??
    stringOrNull(raw.error_description) ??
    stringOrNull(raw.error) ??
    null
  );
}

export type CompanyOAuthRefreshCronSummary = {
  checked: number;
  due: number;
  refreshed: number;
  skipped: number;
  failed: number;
  missingCredentials: boolean;
};

type CompanyRefreshMode = "scheduled" | "if-expired";

type CompanyRefreshResult = {
  ok: boolean;
  refreshed: boolean;
};

const companyRefreshFlights = new Map<string, Promise<CompanyRefreshResult>>();

async function readCompanyInstallation(db: AgentFlowDb, installationId: string) {
  const [row] = await db
    .select({
      id: ghlOAuthInstallations.id,
      companyId: ghlOAuthInstallations.companyId,
      refreshToken: ghlOAuthInstallations.refreshToken,
      userType: ghlOAuthInstallations.userType,
      expiresAt: ghlOAuthInstallations.expiresAt
    })
    .from(ghlOAuthInstallations)
    .where(eq(ghlOAuthInstallations.id, installationId))
    .limit(1);
  return row ?? null;
}

function companyRefreshNeeded(
  mode: CompanyRefreshMode,
  expiresAt: Date | null | undefined,
  now = new Date()
) {
  if (mode === "scheduled") return companyAccessTokenNeedsScheduledRefresh(expiresAt, now);
  return !companyAccessTokenIsUsable(expiresAt, now);
}

async function releaseOrderTransactionBackoff(db: AgentFlowDb, companyId: string) {
  const agencyId = companyId.trim();
  if (!agencyId) return;
  const now = new Date();
  await db
    .update(ghlPaymentOrders)
    .set({
      transactionSyncAfter: now,
      updatedAt: now
    })
    .where(
      and(
        isNull(ghlPaymentOrders.transactionSyncedAt),
        eq(ghlPaymentOrders.isDeleted, false),
        sql`${ghlPaymentOrders.transactionSyncAfter} > ${now}`,
        sql`exists (
          select 1
          from locations
          inner join agencies on agencies.id = locations.agency_id
          where locations.id = ${ghlPaymentOrders.locationId}
            and agencies.ghl_agency_id = ${agencyId}
        )`
      )
    );
}

async function notifyCompanyOAuthRefreshFailure(
  env: GhlOAuthRefreshCredentialEnv,
  input: {
    companyId: string | null;
    expiresAt: Date | null;
    reason: string;
  }
) {
  console.error("[ghl.oauth.company_refresh.failed]", {
    companyId: input.companyId,
    expiresAt: input.expiresAt?.toISOString?.() ?? null,
    reason: input.reason
  });
  if (!companyOAuthRefreshFailureShouldAlert(input.expiresAt)) return;

  const webhookUrl = env.SLACK_CHARGE_FAILURE_WEBHOOK_URL?.trim();
  if (!webhookUrl) {
    console.warn("[ghl.oauth.company_refresh.alert_skipped]", "SLACK_CHARGE_FAILURE_WEBHOOK_URL is not set");
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(webhookUrl);
  } catch {
    console.warn("[ghl.oauth.company_refresh.alert_skipped]", "webhook URL is invalid");
    return;
  }
  if (parsed.protocol !== "https:") {
    console.warn("[ghl.oauth.company_refresh.alert_skipped]", "webhook URL must be https");
    return;
  }

  try {
    const response = await fetch(parsed.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: formatCompanyOAuthRefreshFailureMessage(input)
      }),
      signal: AbortSignal.timeout(5_000)
    });
    if (!response.ok) {
      console.warn("[ghl.oauth.company_refresh.alert_failed]", response.status);
    }
  } catch (error) {
    console.warn(
      "[ghl.oauth.company_refresh.alert_failed]",
      error instanceof Error ? error.message : "slack_request_failed"
    );
  }
}

async function refreshCompanyInstallation(
  env: GhlOAuthRefreshCredentialEnv,
  db: AgentFlowDb,
  installationId: string,
  mode: CompanyRefreshMode
): Promise<CompanyRefreshResult> {
  const current = await readCompanyInstallation(db, installationId);
  if (!current) return { ok: false, refreshed: false };
  if (!companyRefreshNeeded(mode, current.expiresAt)) {
    return { ok: companyAccessTokenIsUsable(current.expiresAt), refreshed: false };
  }

  const refreshToken = current.refreshToken?.trim();
  if (!refreshToken) {
    await notifyCompanyOAuthRefreshFailure(env, {
      companyId: current.companyId,
      expiresAt: current.expiresAt,
      reason: "Refresh token is missing"
    });
    return { ok: false, refreshed: false };
  }

  const refreshed = await refreshGhlAccessTokenWithRefreshToken(env, refreshToken, "Company", {
    fallbackUserType: false
  });
  if (!refreshed) {
    const latest = await readCompanyInstallation(db, installationId);
    if (latest && companyAccessTokenIsUsable(latest.expiresAt) && latest.refreshToken !== refreshToken) {
      return { ok: true, refreshed: false };
    }
    await notifyCompanyOAuthRefreshFailure(env, {
      companyId: current.companyId,
      expiresAt: current.expiresAt,
      reason: "HighLevel rejected the refresh"
    });
    return { ok: false, refreshed: false };
  }

  const saved = await db
    .update(ghlOAuthInstallations)
    .set({
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      expiresAt: addSecondsToNow(refreshed.expiresIn),
      updatedAt: new Date()
    })
    .where(
      and(eq(ghlOAuthInstallations.id, current.id), eq(ghlOAuthInstallations.refreshToken, refreshToken))
    )
    .returning({ id: ghlOAuthInstallations.id });

  if (saved.length === 0) {
    const latest = await readCompanyInstallation(db, installationId);
    return {
      ok: Boolean(latest && companyAccessTokenIsUsable(latest.expiresAt)),
      refreshed: false
    };
  }

  if (current.companyId) {
    await releaseOrderTransactionBackoff(db, current.companyId);
  }
  return { ok: true, refreshed: true };
}

async function refreshCompanyInstallationLocked(
  env: GhlOAuthRefreshCredentialEnv,
  db: AgentFlowDb,
  installationId: string,
  mode: CompanyRefreshMode
): Promise<CompanyRefreshResult> {
  const existing = companyRefreshFlights.get(installationId);
  if (existing) return existing;
  const flight = refreshCompanyInstallation(env, db, installationId, mode).finally(() => {
    companyRefreshFlights.delete(installationId);
  });
  companyRefreshFlights.set(installationId, flight);
  return flight;
}

async function refreshCompanyInstallations(
  env: GhlOAuthRefreshCredentialEnv,
  db: AgentFlowDb,
  installations: Array<{ id: string }>,
  mode: CompanyRefreshMode
) {
  let refreshedCount = 0;
  for (const installation of installations) {
    const result = await refreshCompanyInstallationLocked(env, db, installation.id, mode);
    if (result.refreshed) refreshedCount += 1;
  }
  return refreshedCount;
}

/**
 * Renew agency Company tokens before they expire.
 * Runs even when every subaccount already has a Stripe customer, and refreshes one install at a time
 * because HighLevel invalidates a refresh token as soon as it is used.
 */
export async function refreshCompanyOAuthTokensDueSoon(
  env: GhlOAuthRefreshCredentialEnv & { DATABASE_URL: string },
  db: AgentFlowDb,
  now = new Date()
): Promise<CompanyOAuthRefreshCronSummary> {
  const summary: CompanyOAuthRefreshCronSummary = {
    checked: 0,
    due: 0,
    refreshed: 0,
    skipped: 0,
    failed: 0,
    missingCredentials: false
  };

  const clientId = env.GHL_CLIENT_ID?.trim();
  const clientSecret = env.GHL_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    summary.missingCredentials = true;
    return summary;
  }

  const installations = await db
    .select({
      id: ghlOAuthInstallations.id,
      companyId: ghlOAuthInstallations.companyId,
      expiresAt: ghlOAuthInstallations.expiresAt
    })
    .from(ghlOAuthInstallations)
    .where(eq(ghlOAuthInstallations.userType, "Company"))
    .orderBy(desc(ghlOAuthInstallations.updatedAt));

  summary.checked = installations.length;

  for (const installation of installations) {
    if (!companyAccessTokenNeedsScheduledRefresh(installation.expiresAt, now)) {
      summary.skipped += 1;
      continue;
    }

    summary.due += 1;
    const result = await refreshCompanyInstallationLocked(env, db, installation.id, "scheduled");
    if (result.refreshed) {
      summary.refreshed += 1;
      continue;
    }
    if (result.ok) {
      summary.skipped += 1;
      summary.due -= 1;
      continue;
    }
    summary.failed += 1;
  }

  return summary;
}

/**
 * Rotate Location OAuth rows for one subaccount. Does not touch the agency Company token.
 */
export async function refreshLocationOAuthAccessTokens(
  env: GhlOAuthRefreshCredentialEnv,
  db: AgentFlowDb,
  ghlLocationId: string
): Promise<number> {
  const clientId = env.GHL_CLIENT_ID?.trim();
  const clientSecret = env.GHL_CLIENT_SECRET?.trim();
  const locationId = ghlLocationId.trim();
  if (!clientId || !clientSecret || !locationId) {
    return 0;
  }

  const installations = await db
    .select({
      id: ghlOAuthInstallations.id,
      refreshToken: ghlOAuthInstallations.refreshToken,
      userType: ghlOAuthInstallations.userType
    })
    .from(ghlOAuthInstallations)
    .where(
      and(eq(ghlOAuthInstallations.locationId, locationId), eq(ghlOAuthInstallations.userType, "Location"))
    )
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(3);

  let refreshedCount = 0;
  for (const installation of installations) {
    const refreshToken = installation.refreshToken?.trim();
    if (!refreshToken) continue;
    const refreshed = await refreshGhlAccessTokenWithRefreshToken(env, refreshToken, installation.userType);
    if (!refreshed) continue;
    await db
      .update(ghlOAuthInstallations)
      .set({
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAt: addSecondsToNow(refreshed.expiresIn),
        updatedAt: new Date()
      })
      .where(eq(ghlOAuthInstallations.id, installation.id));
    refreshedCount += 1;
  }
  return refreshedCount;
}

/**
 * Rotate Location OAuth rows for one subaccount.
 * Company tokens refresh only when the stored access token is already expired.
 */
export async function refreshOAuthAccessTokensForLocation(
  env: GhlOAuthRefreshCredentialEnv,
  db: AgentFlowDb,
  ghlLocationId: string
): Promise<number> {
  const clientId = env.GHL_CLIENT_ID?.trim();
  const clientSecret = env.GHL_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return 0;
  }

  const installations = await db
    .select({
      id: ghlOAuthInstallations.id,
      refreshToken: ghlOAuthInstallations.refreshToken,
      userType: ghlOAuthInstallations.userType
    })
    .from(ghlOAuthInstallations)
    .where(
      and(eq(ghlOAuthInstallations.locationId, ghlLocationId), eq(ghlOAuthInstallations.userType, "Location"))
    )
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(3);

  let refreshedCount = 0;
  for (const installation of installations) {
    const refreshToken = installation.refreshToken?.trim();
    if (!refreshToken) continue;
    const refreshed = await refreshGhlAccessTokenWithRefreshToken(env, refreshToken, installation.userType);
    if (!refreshed) continue;
    await db
      .update(ghlOAuthInstallations)
      .set({
        accessToken: refreshed.accessToken,
        refreshToken: refreshed.refreshToken,
        expiresAt: addSecondsToNow(refreshed.expiresIn),
        updatedAt: new Date()
      })
      .where(eq(ghlOAuthInstallations.id, installation.id));
    refreshedCount += 1;
  }

  const companyInstallations = await getCompanyOAuthInstallationsForLocationInternal(db, ghlLocationId);
  refreshedCount += await refreshCompanyInstallations(env, db, companyInstallations, "if-expired");

  return refreshedCount;
}

/** Refresh Company OAuth rows for a GHL agency id only when the access token is expired. */
export async function refreshOAuthAccessTokensForCompany(
  env: GhlOAuthRefreshCredentialEnv,
  db: AgentFlowDb,
  ghlCompanyId: string
): Promise<number> {
  const clientId = env.GHL_CLIENT_ID?.trim();
  const clientSecret = env.GHL_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    return 0;
  }

  const companyId = ghlCompanyId.trim();
  if (!companyId) {
    return 0;
  }

  const installations = await db
    .select({
      id: ghlOAuthInstallations.id
    })
    .from(ghlOAuthInstallations)
    .where(
      and(eq(ghlOAuthInstallations.companyId, companyId), eq(ghlOAuthInstallations.userType, "Company"))
    )
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(8);

  return refreshCompanyInstallations(env, db, installations, "if-expired");
}

/**
 * Company OAuth bearer tokens for SaaS APIs keyed by GHL agency id.
 * Mirrors per-location fetch: optional preemptive refresh when rows are expired.
 */
export async function getCompanyAccessTokensForGhlCompanyId(
  env: GhlOAuthTokenEnv,
  db: AgentFlowDb,
  ghlCompanyId: string,
  options?: { preemptiveOAuthRefresh?: boolean }
) {
  const companyId = usableGhlCompanyId(ghlCompanyId);
  if (!companyId) {
    return [];
  }

  const credentialEnv = env as GhlOAuthRefreshCredentialEnv;
  if (options?.preemptiveOAuthRefresh === true) {
    const cid = credentialEnv.GHL_CLIENT_ID?.trim();
    const csec = credentialEnv.GHL_CLIENT_SECRET?.trim();
    if (cid && csec) {
      await refreshOAuthAccessTokensForCompany(credentialEnv, db, companyId);
    }
  }

  const expiredInstalls = await db
    .select({
      id: ghlOAuthInstallations.id,
      expiresAt: ghlOAuthInstallations.expiresAt
    })
    .from(ghlOAuthInstallations)
    .where(
      and(eq(ghlOAuthInstallations.companyId, companyId), eq(ghlOAuthInstallations.userType, "Company"))
    )
    .limit(8);
  if (expiredInstalls.some((row) => !companyAccessTokenIsUsable(row.expiresAt))) {
    const cid = credentialEnv.GHL_CLIENT_ID?.trim();
    const csec = credentialEnv.GHL_CLIENT_SECRET?.trim();
    if (cid && csec) {
      await refreshOAuthAccessTokensForCompany(credentialEnv, db, companyId);
    }
  }

  const isStillValid = (expiresAt: Date | null | undefined) => {
    if (!expiresAt) return true;
    return expiresAt.getTime() > Date.now() + 60_000;
  };

  const tokenCandidates = new Set<string>();
  const installs = await db
    .select({
      accessToken: ghlOAuthInstallations.accessToken,
      expiresAt: ghlOAuthInstallations.expiresAt
    })
    .from(ghlOAuthInstallations)
    .where(
      and(eq(ghlOAuthInstallations.companyId, companyId), eq(ghlOAuthInstallations.userType, "Company"))
    )
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(5);

  for (const row of installs) {
    if (!isStillValid(row.expiresAt)) continue;
    const token = row.accessToken?.trim();
    if (token) tokenCandidates.add(token);
  }

  if (tokenCandidates.size === 0) {
    for (const row of await getRecentCompanyOAuthInstallations(db, 5)) {
      if (row.companyId?.trim() !== companyId) continue;
      if (!isStillValid(row.expiresAt)) continue;
      const token = row.accessToken?.trim();
      if (token) tokenCandidates.add(token);
    }
  }

  if (tokenCandidates.size === 0) {
    for (const row of installs) {
      const token = row.accessToken?.trim();
      if (token) tokenCandidates.add(token);
    }
  }

  const envToken = env.GHL_API_TOKEN?.trim();
  if (envToken) tokenCandidates.add(envToken);
  return pickCompanyTypedAccessTokens(Array.from(tokenCandidates)).tokens;
}

/** Same precedence as conversational / contact fetch paths (`index.ts` historically). */
export async function getCompanyOAuthInstallationForLocation(db: AgentFlowDb, ghlLocationId: string) {
  const rows = await getCompanyOAuthInstallationsForLocationInternal(db, ghlLocationId);
  return rows[0] ?? null;
}

/** Match `apps/api/src/index.ts` behavior for resolving usable bearer tokens per GHL location. */
export async function getAccessTokensForLocation(
  env: GhlOAuthTokenEnv,
  db: AgentFlowDb,
  ghlLocationId: string,
  options?: {
    hydrateBatchMode?: boolean;
    /** When true (and CLIENT_ID + CLIENT_SECRET configured), rotates OAuth rows via refresh_token before reading installers. Use for outbound GHL calls that need a fresh Bearer (calendar catalog, drills). */
    preemptiveOAuthRefresh?: boolean;
  }
) {
  const hydrateBatch = options?.hydrateBatchMode === true;
  const credentialEnv = env as GhlOAuthRefreshCredentialEnv;

  if (options?.preemptiveOAuthRefresh === true) {
    const cid = credentialEnv.GHL_CLIENT_ID?.trim();
    const csec = credentialEnv.GHL_CLIENT_SECRET?.trim();
    if (cid && csec) {
      await refreshOAuthAccessTokensForLocation(credentialEnv, db, ghlLocationId);
    }
  }

  const tokenCandidates = new Set<string>();
  const addTokenCandidate = (value: string | null | undefined) => {
    const token = value?.trim();
    if (token) {
      tokenCandidates.add(token);
    }
  };
  const isStillValid = (expiresAt: Date | null | undefined) => {
    if (!expiresAt) {
      return true;
    }
    return expiresAt.getTime() > Date.now() + 60_000;
  };

  const locationInstallations = await db
    .select({
      accessToken: ghlOAuthInstallations.accessToken,
      expiresAt: ghlOAuthInstallations.expiresAt
    })
    .from(ghlOAuthInstallations)
    .where(
      and(eq(ghlOAuthInstallations.locationId, ghlLocationId), eq(ghlOAuthInstallations.userType, "Location"))
    )
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(5);
  for (const installation of locationInstallations) {
    if (isStillValid(installation.expiresAt)) {
      addTokenCandidate(installation.accessToken);
    }
  }

  if (hydrateBatch && tokenCandidates.size > 0) {
    addTokenCandidate(env.GHL_API_TOKEN?.trim());
    return Array.from(tokenCandidates);
  }

  let companyInstallations = [
    ...(await getCompanyOAuthInstallationsForLocationInternal(db, ghlLocationId)),
    ...(hydrateBatch ? [] : await getRecentCompanyOAuthInstallations(db, 5))
  ];
  if (companyInstallations.some((row) => !companyAccessTokenIsUsable(row.expiresAt))) {
    const cid = credentialEnv.GHL_CLIENT_ID?.trim();
    const csec = credentialEnv.GHL_CLIENT_SECRET?.trim();
    if (cid && csec) {
      await refreshCompanyInstallations(credentialEnv, db, companyInstallations, "if-expired");
      companyInstallations.splice(
        0,
        companyInstallations.length,
        ...(await getCompanyOAuthInstallationsForLocationInternal(db, ghlLocationId)),
        ...(hydrateBatch ? [] : await getRecentCompanyOAuthInstallations(db, 5))
      );
    }
  }
  const seenCompanyTokens = new Set<string>();
  let hydrateBatchExchangeBudget = hydrateBatch ? 2 : 500;
  for (const installation of companyInstallations) {
    if (hydrateBatch && hydrateBatchExchangeBudget <= 0) {
      break;
    }
    const companyToken = installation.accessToken?.trim();
    if (!companyToken || seenCompanyTokens.has(companyToken)) {
      continue;
    }
    seenCompanyTokens.add(companyToken);

    if (hydrateBatch) {
      hydrateBatchExchangeBudget -= 1;
    }

    const locationToken = await exchangeLocationAccessTokenFromCompanyToken(env, {
      companyId: installation.companyId,
      ghlLocationId,
      companyAccessToken: companyToken
    });
    if (!locationToken) {
      continue;
    }

    addTokenCandidate(locationToken.accessToken);
    await upsertLocationOAuthInstallationFromExchange(db, {
      companyId: installation.companyId,
      ghlLocationId,
      fallbackRefreshToken: installation.refreshToken,
      token: locationToken
    });
  }

  if (tokenCandidates.size === 0) {
    for (const installation of companyInstallations) {
      addTokenCandidate(installation.accessToken);
    }
  }

  addTokenCandidate(env.GHL_API_TOKEN?.trim());
  return Array.from(tokenCandidates);
}

/** Agency Company OAuth tokens for SaaS Configurator APIs (prefer over location-scoped tokens). */
function isOAuthTokenStillValid(expiresAt: Date | null | undefined) {
  if (!expiresAt) return true;
  return expiresAt.getTime() > Date.now() + 60_000;
}

function collectCompanyAccessTokens(
  rows: Array<{ accessToken: string | null; expiresAt: Date | null }>,
  options?: { includeExpired?: boolean }
) {
  const tokenCandidates = new Set<string>();
  for (const installation of rows) {
    if (!options?.includeExpired && !isOAuthTokenStillValid(installation.expiresAt)) {
      continue;
    }
    const token = installation.accessToken?.trim();
    if (token) tokenCandidates.add(token);
  }
  return tokenCandidates;
}

/** Agency Company OAuth tokens; Location-typed JWTs are dropped so SaaS APIs are not called with them. */
export async function getCompanyAccessTokensForGhlLocation(
  env: GhlOAuthTokenEnv,
  db: AgentFlowDb,
  ghlLocationId: string,
  options?: { preemptiveOAuthRefresh?: boolean }
) {
  const credentialEnv = env as GhlOAuthRefreshCredentialEnv;
  const canRefresh = Boolean(credentialEnv.GHL_CLIENT_ID?.trim() && credentialEnv.GHL_CLIENT_SECRET?.trim());

  const loadCompanyInstallations = async () => [
    ...(await getCompanyOAuthInstallationsForLocationInternal(db, ghlLocationId)),
    ...(await getRecentCompanyOAuthInstallations(db, 5))
  ];

  let companyInstallations = await loadCompanyInstallations();
  let tokenCandidates = collectCompanyAccessTokens(companyInstallations);
  const shouldRefreshCompanyTokens = canRefresh && tokenCandidates.size === 0;

  if (shouldRefreshCompanyTokens) {
    const companyIds = new Set<string>();
    const mappedCompanyId = await resolveGhlCompanyIdForLocation(db, ghlLocationId);
    if (mappedCompanyId) companyIds.add(mappedCompanyId);
    for (const installation of companyInstallations) {
      const companyId = installation.companyId?.trim();
      if (companyId) companyIds.add(companyId);
    }
    for (const companyId of companyIds) {
      await refreshOAuthAccessTokensForCompany(credentialEnv, db, companyId);
    }
    if (companyIds.size === 0) {
      await refreshOAuthAccessTokensForLocation(credentialEnv, db, ghlLocationId);
    }
    companyInstallations = await loadCompanyInstallations();
    tokenCandidates = collectCompanyAccessTokens(companyInstallations);
  }

  if (tokenCandidates.size === 0) {
    tokenCandidates = collectCompanyAccessTokens(companyInstallations, { includeExpired: true });
  }

  const picked = pickCompanyTypedAccessTokens(Array.from(tokenCandidates));
  const withSaas = picked.tokens.filter((token) => ghlJwtScopeIncludesSaas(token) === true);
  return {
    tokens: withSaas.length > 0 ? withSaas : picked.tokens,
    rejectedLocationTypedJwt: picked.rejectedLocationTypedJwt
  };
}

export async function resolveGhlCompanyIdForLocation(db: AgentFlowDb, ghlLocationId: string) {
  const [row] = await db
    .select({ ghlAgencyId: agencies.ghlAgencyId })
    .from(locations)
    .innerJoin(agencies, eq(locations.agencyId, agencies.id))
    .where(eq(locations.ghlLocationId, ghlLocationId))
    .limit(1);
  const mapped = usableGhlCompanyId(row?.ghlAgencyId);
  if (mapped) return mapped;

  const [locationInstall] = await db
    .select({ companyId: ghlOAuthInstallations.companyId })
    .from(ghlOAuthInstallations)
    .where(eq(ghlOAuthInstallations.locationId, ghlLocationId))
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(1);
  const fromLocationOauth = usableGhlCompanyId(locationInstall?.companyId);
  if (fromLocationOauth) return fromLocationOauth;

  const companyInstalls = await getCompanyOAuthInstallationsForLocationInternal(db, ghlLocationId);
  for (const installation of companyInstalls) {
    const fromCompanyOauth = usableGhlCompanyId(installation.companyId);
    if (fromCompanyOauth) return fromCompanyOauth;
  }
  return null;
}

/** Move a subaccount off placeholder agencies (`default`, demo, test) onto the real GHL company. */
export async function reattachLocationToGhlCompany(
  db: AgentFlowDb,
  ghlLocationId: string,
  ghlCompanyId: string
) {
  const companyId = usableGhlCompanyId(ghlCompanyId);
  const locationId = ghlLocationId.trim();
  if (!companyId || !locationId) return false;

  const [current] = await db
    .select({ ghlAgencyId: agencies.ghlAgencyId })
    .from(locations)
    .innerJoin(agencies, eq(locations.agencyId, agencies.id))
    .where(eq(locations.ghlLocationId, locationId))
    .limit(1);
  if (usableGhlCompanyId(current?.ghlAgencyId) === companyId) {
    return false;
  }

  const now = new Date();
  const [agency] = await db
    .insert(agencies)
    .values({ ghlAgencyId: companyId, updatedAt: now })
    .onConflictDoUpdate({
      target: agencies.ghlAgencyId,
      set: { updatedAt: now }
    })
    .returning({ id: agencies.id });
  if (!agency) return false;

  await db
    .update(locations)
    .set({ agencyId: agency.id, updatedAt: now })
    .where(eq(locations.ghlLocationId, locationId));
  return true;
}

export async function pickGhlCompanyIdForSaasCatalog(db: AgentFlowDb): Promise<string | null> {
  const companyRows = await db
    .select({
      companyId: ghlOAuthInstallations.companyId,
      scope: ghlOAuthInstallations.scope
    })
    .from(ghlOAuthInstallations)
    .where(eq(ghlOAuthInstallations.userType, "Company"))
    .orderBy(desc(ghlOAuthInstallations.updatedAt))
    .limit(20);

  for (const row of companyRows) {
    const companyId = usableGhlCompanyId(row.companyId);
    if (!companyId) continue;
    if (row.scope?.trim() && !oauthInstallationScopeIncludesSaas(row.scope)) continue;
    if (oauthInstallationScopeIncludesSaas(row.scope) && (row.scope ?? "").toLowerCase().includes("saas")) {
      return companyId;
    }
  }

  const usableFromOauth = pickFirstUsableGhlCompanyId(companyRows.map((row) => row.companyId));
  if (usableFromOauth) return usableFromOauth;

  const agencyRows = await db.select({ ghlAgencyId: agencies.ghlAgencyId }).from(agencies);
  return pickFirstUsableGhlCompanyId(agencyRows.map((row) => row.ghlAgencyId));
}

/** Keep a real company mapping when a later webhook only has the placeholder agency `default`. */
export function locationAgencyIdPreserveUnlessPlaceholder() {
  return sql`
    CASE
      WHEN EXISTS (
        SELECT 1 FROM agencies AS incoming_agency
        WHERE incoming_agency.id = EXCLUDED.agency_id
          AND (
            incoming_agency.ghl_agency_id = 'default'
            OR incoming_agency.ghl_agency_id LIKE 'agency_demo%'
            OR incoming_agency.ghl_agency_id LIKE 'test-company%'
          )
      ) THEN ${locations.agencyId}
      ELSE EXCLUDED.agency_id
    END
  `;
}
