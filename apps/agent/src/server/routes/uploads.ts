import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  ProtocolValidationError,
  validateFileName,
} from "../../../../../packages/protocol/src/index.js";
import type { AgentState } from "../agent-state.js";
import { HttpError, sendJson } from "../middleware/security.js";

/**
 * Streams a browser-uploaded file directly to a safe staging directory while
 * computing SHA-256 incrementally and enforcing a hard byte limit.
 *
 * File metadata is passed via headers:
 *   x-meshdrop-filename: URL-encoded base filename (validated against traversal)
 */
export async function handleUploadRoute(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  state: AgentState,
): Promise<boolean> {
  if (req.method !== "POST" || pathname !== "/api/uploads") {
    return false;
  }

  const rawHeader = req.headers["x-meshdrop-filename"];
  const encodedName = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  let decodedName = "";
  if (typeof encodedName === "string") {
    try {
      decodedName = decodeURIComponent(encodedName);
    } catch {
      throw new HttpError(400, "INVALID_PATH", "Invalid URL-encoded x-meshdrop-filename header");
    }
  }

  let safeName: string;
  try {
    safeName = validateFileName(decodedName);
  } catch (err) {
    throw new HttpError(
      400,
      err instanceof ProtocolValidationError ? err.code : "INVALID_PATH",
      err instanceof Error ? err.message : "Invalid filename",
    );
  }

  const contentLengthHeader = req.headers["content-length"];
  if (typeof contentLengthHeader === "string") {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > state.maxUploadBytes) {
      throw new HttpError(
        413,
        "UPLOAD_TOO_LARGE",
        `Upload exceeds maximum size of ${state.maxUploadBytes} bytes`,
      );
    }
  }

  await fsp.mkdir(state.stagingDir, { recursive: true });
  const uploadId = crypto.randomUUID();
  const stagingPath = path.join(state.stagingDir, `${uploadId}.upload`);

  const hash = crypto.createHash("sha256");
  let bytesWritten = 0;

  const meter = new Transform({
    highWaterMark: state.highWaterMark,
    transform(chunk: Buffer, _encoding, callback) {
      bytesWritten += chunk.byteLength;
      if (bytesWritten > state.maxUploadBytes) {
        callback(
          new HttpError(
            413,
            "UPLOAD_TOO_LARGE",
            `Upload exceeds maximum size of ${state.maxUploadBytes} bytes`,
          ),
        );
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });

  const sink = fs.createWriteStream(stagingPath, { highWaterMark: state.highWaterMark });

  try {
    await pipeline(req, meter, sink);
  } catch (err) {
    await fsp.rm(stagingPath, { force: true }).catch(() => {});
    if (err instanceof HttpError) throw err;
    throw new HttpError(
      400,
      "UPLOAD_FAILED",
      `Streaming upload failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const sha256 = hash.digest("hex");
  const record = {
    uploadId,
    fileName: safeName,
    fileSize: bytesWritten,
    sha256,
    createdAt: new Date().toISOString(),
    stagingPath,
  };
  state.registerUpload(record);

  state.logger.info("upload_staged", {
    uploadId,
    fileName: safeName,
    fileSize: bytesWritten,
  });

  sendJson(res, 201, {
    upload: {
      uploadId: record.uploadId,
      fileName: record.fileName,
      fileSize: record.fileSize,
      sha256: record.sha256,
      createdAt: record.createdAt,
    },
  });
  return true;
}
