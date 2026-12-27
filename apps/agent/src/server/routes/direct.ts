import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  ProtocolValidationError,
  resolveSafeDestination,
  validateFileName,
} from "../../../../../packages/protocol/src/index.js";
import type { AgentState } from "../agent-state.js";
import { HttpError, sendJson } from "../middleware/security.js";

const DIRECT_FILE_RE = /^\/api\/direct\/files\/(.+)$/;

export type FileCategory =
  | "images"
  | "videos"
  | "audio"
  | "documents"
  | "archives"
  | "other";

export interface DirectFileEntry {
  name: string;
  size: number;
  modifiedAt: string;
  category: FileCategory;
  mimeType: string;
  sha256?: string;
}

interface DirectIndexData {
  files: Record<string, { sha256: string; uploadedAt: string }>;
}

const IMAGE_EXTS: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
};

const VIDEO_EXTS: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".m4v": "video/mp4",
};

const AUDIO_EXTS: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
};

const DOCUMENT_EXTS: Record<string, string> = {
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const ARCHIVE_EXTS: Record<string, string> = {
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".gz": "application/gzip",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
};

export function classifyFile(fileName: string): { category: FileCategory; mimeType: string } {
  const ext = path.extname(fileName).toLowerCase();
  if (ext in IMAGE_EXTS) return { category: "images", mimeType: IMAGE_EXTS[ext]! };
  if (ext in VIDEO_EXTS) return { category: "videos", mimeType: VIDEO_EXTS[ext]! };
  if (ext in AUDIO_EXTS) return { category: "audio", mimeType: AUDIO_EXTS[ext]! };
  if (ext in DOCUMENT_EXTS) return { category: "documents", mimeType: DOCUMENT_EXTS[ext]! };
  if (ext in ARCHIVE_EXTS) return { category: "archives", mimeType: ARCHIVE_EXTS[ext]! };
  return { category: "other", mimeType: "application/octet-stream" };
}

function getIndexPath(destDir: string): string {
  return path.join(destDir, ".meshdrop", "direct-index.json");
}

async function loadDirectIndex(destDir: string): Promise<DirectIndexData> {
  try {
    const raw = await fsp.readFile(getIndexPath(destDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<DirectIndexData>;
    if (parsed && typeof parsed.files === "object" && parsed.files !== null) {
      return { files: parsed.files };
    }
  } catch {
    // Missing or unreadable index falls back to empty
  }
  return { files: {} };
}

async function saveDirectIndex(destDir: string, index: DirectIndexData): Promise<void> {
  const indexPath = getIndexPath(destDir);
  await fsp.mkdir(path.dirname(indexPath), { recursive: true });
  const tmpPath = `${indexPath}.${process.pid}.tmp`;
  const fh = await fsp.open(tmpPath, "w");
  try {
    await fh.writeFile(JSON.stringify(index, null, 2), "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmpPath, indexPath);
}

function decodeAndValidateName(raw: string | undefined): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new HttpError(400, "INVALID_PATH", "Missing filename");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "INVALID_PATH", "Invalid URL-encoded filename");
  }
  try {
    return validateFileName(decoded);
  } catch (err) {
    throw new HttpError(
      400,
      err instanceof ProtocolValidationError ? err.code : "INVALID_PATH",
      err instanceof Error ? err.message : "Invalid filename",
    );
  }
}

async function resolveUniqueDestination(destDir: string, safeName: string): Promise<{
  finalName: string;
  finalPath: string;
}> {
  const initialPath = resolveSafeDestination(destDir, safeName);
  try {
    await fsp.access(initialPath);
  } catch {
    return { finalName: safeName, finalPath: initialPath };
  }

  const ext = path.extname(safeName);
  const base = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}-${i}${ext}`;
    if (candidate.length > 255) break;
    const candidatePath = resolveSafeDestination(destDir, candidate);
    try {
      await fsp.access(candidatePath);
    } catch {
      return { finalName: candidate, finalPath: candidatePath };
    }
  }
  throw new HttpError(409, "FILE_EXISTS", `Too many files named '${safeName}'`);
}

function parseRangeHeader(
  header: string | undefined,
  totalSize: number,
): { start: number; end: number } | null {
  if (!header || !header.startsWith("bytes=")) return null;
  const spec = header.slice(6).split(",")[0]?.trim();
  if (!spec) return null;
  const [rawStart, rawEnd] = spec.split("-");
  if (!rawStart && !rawEnd) return null;

  let start: number;
  let end: number;

  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(totalSize - suffix, 0);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
  }

  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    start >= totalSize
  ) {
    return null;
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

/**
 * Browser-direct (Phone <-> PC) routes over LAN HTTP.
 * Zero installs required on the phone: open http://<PC_IP>:7778 in a browser.
 * Files live directly inside destinationDir and persist across server restarts.
 */
export async function handleDirectRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  pathname: string,
  state: AgentState,
  reqUrl?: URL,
): Promise<boolean> {
  // List files currently in the agent's destination folder (merged with persisted index)
  if (req.method === "GET" && pathname === "/api/direct/files") {
    await fsp.mkdir(state.destinationDir, { recursive: true });
    const [entries, index] = await Promise.all([
      fsp.readdir(state.destinationDir, { withFileTypes: true }),
      loadDirectIndex(state.destinationDir),
    ]);
    const files: DirectFileEntry[] = [];
    const alive = new Set<string>();

    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isFile()) continue;
      alive.add(entry.name);
      const fullPath = path.join(state.destinationDir, entry.name);
      try {
        const st = await fsp.stat(fullPath);
        const { category, mimeType } = classifyFile(entry.name);
        const meta = index.files[entry.name];
        files.push({
          name: entry.name,
          size: st.size,
          modifiedAt: st.mtime.toISOString(),
          category,
          mimeType,
          ...(meta?.sha256 ? { sha256: meta.sha256 } : {}),
        });
      } catch {
        // Ignore files removed concurrently
      }
    }

    // Prune stale index entries for files manually deleted from disk
    let pruned = false;
    for (const name of Object.keys(index.files)) {
      if (!alive.has(name)) {
        delete index.files[name];
        pruned = true;
      }
    }
    if (pruned) {
      await saveDirectIndex(state.destinationDir, index).catch(() => {});
    }

    files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    sendJson(res, 200, { files });
    return true;
  }

  // Direct streaming upload from a phone/browser directly into destinationDir
  if (req.method === "POST" && pathname === "/api/direct/upload") {
    const rawHeader = req.headers["x-meshdrop-filename"];
    const encodedName = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const safeName = decodeAndValidateName(encodedName);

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
    await fsp.mkdir(state.destinationDir, { recursive: true });
    const tempPath = path.join(state.stagingDir, `direct-${crypto.randomUUID()}.part`);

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

    const sink = fs.createWriteStream(tempPath, { highWaterMark: state.highWaterMark });
    try {
      await pipeline(req, meter, sink);
    } catch (err) {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
      if (err instanceof HttpError) throw err;
      throw new HttpError(
        400,
        "UPLOAD_FAILED",
        `Direct upload failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const sha256 = hash.digest("hex");
    const { finalName, finalPath } = await resolveUniqueDestination(state.destinationDir, safeName);
    await fsp.rename(tempPath, finalPath);

    const now = new Date().toISOString();
    const { category, mimeType } = classifyFile(finalName);

    // Persist metadata index so SHA-256 & category survive server restarts
    const index = await loadDirectIndex(state.destinationDir);
    index.files[finalName] = { sha256, uploadedAt: now };
    await saveDirectIndex(state.destinationDir, index);

    const record = {
      id: crypto.randomUUID(),
      direction: "receive" as const,
      status: "completed" as const,
      fileName: finalName,
      fileSize: bytesWritten,
      sourceDevice: { id: "browser", name: "Browser / Phone" },
      targetDevice: { id: state.id, name: state.name },
      bytesTransferred: bytesWritten,
      completedChunks: 1,
      totalChunks: 1,
      progressPct: 100,
      throughputMBps: 0,
      retryCount: 0,
      failedAttempts: 0,
      sha256,
      verified: true,
      createdAt: now,
      updatedAt: now,
    };
    state.emit("transfer.completed", record);

    state.logger.info("direct_upload_saved", {
      fileName: finalName,
      fileSize: bytesWritten,
      category,
      sha256,
    });

    sendJson(res, 201, {
      file: {
        name: finalName,
        size: bytesWritten,
        modifiedAt: now,
        category,
        mimeType,
        sha256,
      },
    });
    return true;
  }

  // Stream download, inline thumbnail/video preview (with Range support), or delete
  const match = DIRECT_FILE_RE.exec(pathname);
  if (match) {
    const safeName = decodeAndValidateName(match[1]);
    let targetPath: string;
    try {
      targetPath = resolveSafeDestination(state.destinationDir, safeName);
    } catch (err) {
      throw new HttpError(
        400,
        err instanceof ProtocolValidationError ? err.code : "INVALID_PATH",
        err instanceof Error ? err.message : "Invalid path",
      );
    }

    if (req.method === "GET" || req.method === "HEAD") {
      let stat: fs.Stats;
      try {
        stat = await fsp.lstat(targetPath);
      } catch {
        throw new HttpError(404, "FILE_NOT_FOUND", `File '${safeName}' not found`);
      }
      if (!stat.isFile()) {
        throw new HttpError(404, "FILE_NOT_FOUND", `File '${safeName}' is not a regular file`);
      }

      const inline = reqUrl?.searchParams.get("inline") === "1";
      const { mimeType } = classifyFile(safeName);
      const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
      const encodedStar = encodeURIComponent(safeName);

      // Avoid executing untrusted SVG inline as active content
      const serveInline = inline && mimeType !== "image/svg+xml";
      const contentType = serveInline ? mimeType : "application/octet-stream";
      const disposition = serveInline
        ? `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedStar}`
        : `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedStar}`;

      const range = parseRangeHeader(req.headers.range, stat.size);
      if (range) {
        const chunkLen = range.end - range.start + 1;
        res.writeHead(206, {
          "Content-Type": contentType,
          "Content-Length": chunkLen,
          "Content-Range": `bytes ${range.start}-${range.end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Disposition": disposition,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": serveInline ? "private, max-age=300" : "no-store",
        });
        if (req.method === "HEAD") {
          res.end();
          return true;
        }
        const stream = fs.createReadStream(targetPath, {
          start: range.start,
          end: range.end,
          highWaterMark: state.highWaterMark,
        });
        await pipeline(stream, res);
        return true;
      }

      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": stat.size,
        "Accept-Ranges": "bytes",
        "Content-Disposition": disposition,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": serveInline ? "private, max-age=300" : "no-store",
      });

      if (req.method === "HEAD") {
        res.end();
        return true;
      }

      const stream = fs.createReadStream(targetPath, { highWaterMark: state.highWaterMark });
      await pipeline(stream, res);
      return true;
    }

    if (req.method === "DELETE") {
      try {
        const stat = await fsp.lstat(targetPath);
        if (!stat.isFile()) {
          throw new HttpError(404, "FILE_NOT_FOUND", `File '${safeName}' not found`);
        }
        await fsp.rm(targetPath);
        const index = await loadDirectIndex(state.destinationDir);
        if (safeName in index.files) {
          delete index.files[safeName];
          await saveDirectIndex(state.destinationDir, index);
        }
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(404, "FILE_NOT_FOUND", `File '${safeName}' not found`);
      }
      sendJson(res, 200, { deleted: safeName });
      return true;
    }
  }

  return false;
}
