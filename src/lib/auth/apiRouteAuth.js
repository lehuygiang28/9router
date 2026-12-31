import { NextResponse } from "next/server";
import { isLocalRequest } from "@/dashboardGuard";
import { getSettings } from "@/lib/localDb";
import { verifyDashboardAuthToken } from "@/lib/auth/dashboardSession";
import { hasValidCliToken } from "@/lib/auth/cliToken";

export function readAuthTokenCookie(request) {
  return request.cookies?.get?.("auth_token")?.value ?? null;
}

export async function hasDashboardSession(request) {
  return verifyDashboardAuthToken(readAuthTokenCookie(request));
}

/** requireLogin=false on a genuine loopback dashboard request (not middleware-only). */
export async function allowsOpenLocalDashboard(request) {
  if (!isLocalRequest(request)) return false;
  try {
    const settings = await getSettings();
    return settings?.requireLogin === false;
  } catch {
    return false;
  }
}

/** Dashboard JSON routes: JWT, valid CLI token, or open local dashboard when configured. */
export async function requireProtectedDashboardApi(request, headers) {
  if (await hasValidCliToken(request)) return null;
  if (await hasDashboardSession(request)) return null;
  if (await allowsOpenLocalDashboard(request)) return null;
  return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers });
}

/** Sensitive routes (reset-password): JWT or valid CLI token only. */
export async function requireCliOrDashboardSession(request) {
  if (await hasValidCliToken(request)) return null;
  if (await hasDashboardSession(request)) return null;
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}