import { NextResponse } from "next/server";
import {
  normalizeScopedPrompts,
  patchScopedPrompt,
  getSettings,
  parsePatchScopedMessages,
} from "@/lib/db/repos/settingsRepo.js";
import { resolveProviderAlias } from "open-sse/services/model.js";

export const dynamic = "force-dynamic";

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isSafeId(id) {
  return typeof id === "string" && id.length > 0 && !UNSAFE_OBJECT_KEYS.has(id);
}

export async function GET() {
  try {
    const settings = await getSettings();
    return NextResponse.json(normalizeScopedPrompts(settings));
  } catch (error) {
    console.log("Error reading scoped prompts:", error);
    return NextResponse.json({ error: "Failed to read scoped prompts" }, { status: 500 });
  }
}

export async function PATCH(request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid body" }, { status: 400 });
    }

    const { scope, providerId, modelId, comboId, prompt, messages } = body;
    if (scope !== "provider" && scope !== "model" && scope !== "combo") {
      return NextResponse.json({ error: "Invalid scope" }, { status: 400 });
    }
    if (messages === undefined && prompt === undefined) {
      return NextResponse.json({ error: "messages or prompt is required" }, { status: 400 });
    }

    let canonicalProvider = providerId;
    if (scope === "provider" || scope === "model") {
      if (!isSafeId(providerId)) {
        return NextResponse.json({ error: "Invalid providerId" }, { status: 400 });
      }
      canonicalProvider = resolveProviderAlias(providerId);
    }
    if (scope === "model" && !isSafeId(modelId)) {
      return NextResponse.json({ error: "Invalid modelId" }, { status: 400 });
    }
    if (scope === "combo" && !isSafeId(comboId)) {
      return NextResponse.json({ error: "Invalid comboId" }, { status: 400 });
    }

    let parsedMessages;
    try {
      parsedMessages = parsePatchScopedMessages({ messages, prompt });
    } catch (parseErr) {
      if (parseErr?.status === 400) {
        return NextResponse.json({ error: parseErr.message }, { status: 400 });
      }
      throw parseErr;
    }

    const settings = await patchScopedPrompt({
      scope,
      providerId: canonicalProvider,
      modelId,
      comboId,
      messages: parsedMessages,
    });
    return NextResponse.json(normalizeScopedPrompts(settings));
  } catch (error) {
    if (error?.status === 400) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    console.log("Error patching scoped prompt:", error);
    return NextResponse.json({ error: "Failed to update scoped prompt" }, { status: 500 });
  }
}