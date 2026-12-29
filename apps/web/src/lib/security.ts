import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import type { SessionPayload } from "./types";

const SESSION_COOKIE = "meshdrop_session";

interface SecretGlobal {
  __meshdropSessionSecret?: string;
}

function getSigningSecret(): string {
  if (process.env.MESHDROP_SESSION_SECRET) {
    return process.env.MESHDROP_SESSION_SECRET;
  }
  const g = globalThis as unknown as SecretGlobal;
  if (!g.__meshdropSessionSecret) {
    g.__meshdropSessionSecret = crypto.randomBytes(32).toString("hex");
  }
  return g.__meshdropSessionSecret;
}

export function isHttpsRequest(req: NextRequest): boolean {
  const forwarded = req.headers.get("x-forwarded-proto");
  if (forwarded) return forwarded.split(",")[0]?.trim() === "https";
  return req.nextUrl.protocol === "https:";
}

export function generateRoomId(): string {
  return crypto.randomBytes(9).toString("base64url");
}

export function generateInviteSecret(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function generateId(prefix = ""): string {
  const id = crypto.randomBytes(12).toString("base64url");
  return prefix ? `${prefix}_${id}` : id;
}

export function hashInviteSecret(secret: string): string {
  return crypto.createHash("sha256").update(secret, "utf8").digest("hex");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return crypto.timingSafeEqual(ba, bb);
}

export function sanitizeFileName(raw: unknown): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("Filename must be a non-empty string");
  }
  const clean = raw.trim().slice(0, 255);
  if (clean.includes("/") || clean.includes("\\") || clean.includes("..")) {
    throw new Error("Filename contains invalid path characters");
  }
  return clean;
}

export function signSession(payload: SessionPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifySession(token: string | undefined): SessionPayload | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  if (!encoded || !sig) return null;

  const expected = crypto
    .createHmac("sha256", getSigningSecret())
    .update(encoded)
    .digest("base64url");

  if (!timingSafeEqualHex(sig, expected)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as SessionPayload;
    if (!parsed.roomId || !parsed.participantId || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function getSessionFromRequest(req: NextRequest): SessionPayload | null {
  const authHeader = req.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const verified = verifySession(authHeader.slice(7).trim());
    if (verified) return verified;
  }
  const cookie = req.cookies.get(SESSION_COOKIE)?.value;
  return verifySession(cookie);
}

export function getSessionCookieName(): string {
  return SESSION_COOKIE;
}

export function isSameOrigin(req: NextRequest): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  const host = req.headers.get("host");
  if (!host) return false;
  try {
    const parsed = new URL(origin);
    return parsed.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}
