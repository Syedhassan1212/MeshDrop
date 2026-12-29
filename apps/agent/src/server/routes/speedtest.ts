import crypto from "node:crypto";
import type http from "node:http";
import type { AgentState } from "../agent-state.js";
import { HttpError, sendJson } from "../middleware/security.js";

const MAX_SPEEDTEST_BYTES = 128 * 1024 * 1024; // 128 MiB cap
const CHUNK_BYTES = 256 * 1024; // 256 KiB chunks reduce syscall overhead on Wi-Fi

// Reusable 256 KiB buffer filled once with pseudo-random bytes to avoid per-chunk allocation
// and avoid OS/Wi-Fi compression skewing results.
const SHARED_TEST_CHUNK = crypto.randomBytes(CHUNK_BYTES);

/**
 * Lightweight browser <-> agent Wi-Fi speed test endpoints (no disk I/O).
 *   GET  /api/speedtest/download?mb=16
 *   POST /api/speedtest/upload
 */
export async function handleSpeedtestRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  reqUrl: URL,
  _state: AgentState,
): Promise<boolean> {
  if (req.method === "GET" && pathname === "/api/speedtest/download") {
    const mbRaw = Number(reqUrl.searchParams.get("mb") ?? "16");
    const mb = Number.isFinite(mbRaw) ? Math.min(128, Math.max(1, Math.floor(mbRaw))) : 16;
    const totalBytes = mb * 1024 * 1024;

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": totalBytes,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });

    let remaining = totalBytes;
    const writeNext = () => {
      while (remaining > 0 && !res.destroyed) {
        const toSend = Math.min(CHUNK_BYTES, remaining);
        const buf = toSend === CHUNK_BYTES ? SHARED_TEST_CHUNK : SHARED_TEST_CHUNK.subarray(0, toSend);
        remaining -= toSend;
        const ok = res.write(buf);
        if (!ok) {
          res.once("drain", writeNext);
          return;
        }
      }
      if (!res.destroyed) {
        res.end();
      }
    };

    req.once("close", () => {
      if (!res.writableEnded) res.destroy();
    });
    writeNext();
    return true;
  }

  if (req.method === "POST" && pathname === "/api/speedtest/upload") {
    const contentLengthHeader = req.headers["content-length"];
    if (typeof contentLengthHeader === "string") {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MAX_SPEEDTEST_BYTES) {
        throw new HttpError(413, "PAYLOAD_TOO_LARGE", `Speed test exceeds ${MAX_SPEEDTEST_BYTES} bytes`);
      }
    }

    const start = performance.now();
    let bytes = 0;

    for await (const chunk of req) {
      bytes += Buffer.isBuffer(chunk) ? chunk.byteLength : Buffer.byteLength(chunk);
      if (bytes > MAX_SPEEDTEST_BYTES) {
        throw new HttpError(413, "PAYLOAD_TOO_LARGE", `Speed test exceeds ${MAX_SPEEDTEST_BYTES} bytes`);
      }
    }

    const durationMs = Math.max(performance.now() - start, 0.001);
    const seconds = durationMs / 1000;
    const throughputMBps = bytes / 1_000_000 / seconds;
    const throughputMbps = (bytes * 8) / 1_000_000 / seconds;

    sendJson(res, 200, {
      bytes,
      durationMs: Math.round(durationMs * 100) / 100,
      throughputMBps: Math.round(throughputMBps * 100) / 100,
      throughputMbps: Math.round(throughputMbps * 100) / 100,
    });
    return true;
  }

  return false;
}
