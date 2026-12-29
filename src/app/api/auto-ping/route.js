// Auth: non-public /api/* routes require dashboard JWT (see src/dashboardGuard.js).
import { NextResponse } from "next/server";
import { getSettings, patchAutoPingModel } from "@/lib/db/repos/settingsRepo.js";
import { getProviderConnections } from "@/lib/localDb";
import { getDisabledModels } from "@/lib/disabledModelsDb.js";
import {
  AUTO_PING_PROVIDER_IDS,
  assertValidAutoPingPatch,
  buildAutoPingProviderState,
  buildAutoPingProviderStatus,
  isAutoPingProviderId,
  providerAliasForAutoPing,
} from "@/shared/services/autoPingModels.js";

export const dynamic = "force-dynamic";

function disabledIdsForProvider(providerId, disabledByAlias) {
  const alias = providerAliasForAutoPing(providerId);
  const list = disabledByAlias?.[alias];
  return Array.isArray(list) ? list : [];
}

export async function GET() {
  try {
    const [settings, disabledByAlias] = await Promise.all([
      getSettings(),
      getDisabledModels().catch(() => ({})),
    ]);
    const payload = {};
    for (const providerId of AUTO_PING_PROVIDER_IDS) {
      const disabledIds = disabledIdsForProvider(providerId, disabledByAlias);
      const connections = await getProviderConnections({ provider: providerId }).catch(() => []);
      const modelState = buildAutoPingProviderState(providerId, settings, disabledIds);
      const pingStatus = buildAutoPingProviderStatus(providerId, settings, connections);
      payload[providerId] = { ...modelState, ...pingStatus };
    }
    return NextResponse.json(payload);
  } catch (error) {
    console.log("Error reading auto-ping models:", error);
    return NextResponse.json({ error: "Failed to read auto-ping models" }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }

    const { providerId, model } = body;
    const disabledByAlias = await getDisabledModels().catch(() => ({}));
    const disabledIds = isAutoPingProviderId(providerId)
      ? disabledIdsForProvider(providerId, disabledByAlias)
      : [];

    try {
      assertValidAutoPingPatch(providerId, model, disabledIds);
    } catch (err) {
      if (err?.status === 400) {
        return NextResponse.json({ error: err.message }, { status: 400 });
      }
      throw err;
    }

    const modelToStore = model === null || model === "" ? null : String(model).trim();
    const settings = await patchAutoPingModel(providerId, modelToStore);

    const nextDisabled = disabledIdsForProvider(providerId, disabledByAlias);
    return NextResponse.json({
      [providerId]: buildAutoPingProviderState(providerId, settings, nextDisabled),
    });
  } catch (error) {
    if (error?.status === 400) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.log("Error patching auto-ping model:", error);
    return NextResponse.json({ error: "Failed to update auto-ping model" }, { status: 500 });
  }
}