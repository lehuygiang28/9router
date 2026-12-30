import { NextResponse } from "next/server";
import { updateSettings } from "@/lib/localDb";
import { requireCliOrDashboardSession } from "@/lib/auth/apiRouteAuth";

// Reset dashboard password to default by clearing the stored hash.
// Local-only middleware gate plus handler auth (CLI token or dashboard JWT).
export async function POST(request) {
  const gate = await requireCliOrDashboardSession(request);
  if (gate) return gate;
  try {
    await updateSettings({ password: null });
    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}
