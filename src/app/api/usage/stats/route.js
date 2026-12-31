import { getUsageStats, getUsageStatsForKeyId } from "@/lib/usageDb";
import { viewerTimeZoneFromRequest } from "@/lib/api/viewerTimeZone.js";
import { parseUsagePeriodFromSearchParams } from "@/lib/api/usageQuery.js";
import { parseUsageQuery } from "../usageQuery.js";
import { sleepUsageStatsDemoDelay } from "@/lib/api/usageDemoDelay.js";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    if (searchParams.has("keyId")) {
      const { period, keyId, error } = parseUsageQuery(request);
      if (error) return NextResponse.json({ error }, { status: 400 });
      const result = await getUsageStatsForKeyId(period, keyId);
      if (result === null) {
        return NextResponse.json({ error: "Unknown keyId" }, { status: 404 });
      }
      return NextResponse.json(result);
    }
    const tz = viewerTimeZoneFromRequest(request);
    const parsed = parseUsagePeriodFromSearchParams(searchParams, tz);

    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    await sleepUsageStatsDemoDelay();

    const stats = await getUsageStats(parsed.period, tz, parsed.customRange);
    return NextResponse.json(stats);
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return NextResponse.json({ error: "Failed to fetch usage stats" }, { status: 500 });
  }
}