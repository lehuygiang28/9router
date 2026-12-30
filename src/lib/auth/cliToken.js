import crypto from "node:crypto";
import { getConsistentMachineId } from "@/shared/utils/machineId";

export const CLI_TOKEN_HEADER = "x-9r-cli-token";
export const CLI_TOKEN_SALT = "9r-cli-auth";

let cachedCliToken = null;

export async function getExpectedCliToken() {
  if (!cachedCliToken) {
    cachedCliToken = await getConsistentMachineId(CLI_TOKEN_SALT);
  }
  return cachedCliToken;
}

export function timingSafeEqualStrings(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

export async function hasValidCliToken(request) {
  const provided = request.headers.get(CLI_TOKEN_HEADER);
  if (!provided) return false;
  return timingSafeEqualStrings(provided, await getExpectedCliToken());
}