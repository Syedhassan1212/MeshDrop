import type http from "node:http";
import net from "node:net";
import os from "node:os";

const LOCAL_HOSTNAME = os.hostname().toLowerCase();
const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB

function extractHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon === -1) return trimmed;
  return trimmed.slice(0, colon);
}

export function isPrivateOrLoopbackIp(host: string): boolean {
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (net.isIPv4(host)) {
    const parts = host.split(".").map(Number);
    const a = parts[0] ?? -1;
    const b = parts[1] ?? -1;
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
  }
  if (net.isIPv6(host)) {
    const lower = host.toLowerCase();
    if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd") || lower === "::1") {
      return true;
    }
  }
  return false;
}

/**
 * Mitigates DNS rebinding by accepting only IP literals, localhost, .local mDNS names,
 * or the machine's own hostname in the HTTP Host header.
 */
export function isAllowedHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const hostname = extractHostname(hostHeader);
  if (hostname.length === 0) return false;
  if (net.isIP(hostname) !== 0) return true;
  if (hostname === "localhost" || hostname === LOCAL_HOSTNAME) return true;
  if (hostname.endsWith(".local")) return true;
  return false;
}

/**
 * Validates Origin for API mutations and WebSocket upgrades.
 * Allows missing Origin (non-browser clients/agents) or an Origin matching the Host header.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  hostHeader: string | undefined,
): boolean {
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (!hostHeader) return isPrivateOrLoopbackIp(parsed.hostname);
  return parsed.host.toLowerCase() === hostHeader.trim().toLowerCase();
}

export function validatePeerAddress(host: unknown, port: unknown): { host: string; port: number } {
  if (typeof host !== "string" || host.trim().length === 0 || host.length > 255) {
    throw new HttpError(400, "INVALID_HOST", "Peer host must be a valid IP address or hostname");
  }
  const cleanHost = host.trim();
  if (/[\s/?#@\\]/.test(cleanHost)) {
    throw new HttpError(400, "INVALID_HOST", "Peer host contains invalid characters");
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, "INVALID_PORT", "Peer port must be an integer between 1 and 65535");
  }
  return { host: cleanHost, port };
}

export class HttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: http.IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }

  if (total === 0) {
    return {} as T;
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body is not valid JSON");
  }
}
