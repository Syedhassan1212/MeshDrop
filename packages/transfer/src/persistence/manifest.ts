import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  computeChunkRange,
  DEFAULT_STREAM_HIGH_WATER_MARK,
  isValidSha256,
  isValidTransferId,
  PROTOCOL_VERSION,
} from "../../../protocol/src/index.js";
import { sha256FileHandleRange } from "../integrity/hash.js";

export interface TransferManifest {
  v: typeof PROTOCOL_VERSION;
  transferId: string;
  fileName: string;
  fileSize: number;
  fileSha256: string;
  chunkSize: number;
  totalChunks: number;
  tempFilePath: string;
  finalFilePath: string;
  createdAt: string;
  updatedAt: string;
  /** Maps chunk index (as string key in JSON) to its verified SHA-256 hex digest. */
  completedChunks: Record<string, string>;
}

export function getTransferPaths(
  destinationDir: string,
  transferId: string,
  finalFilePath: string,
): { tempFilePath: string; manifestPath: string } {
  const stateDir = path.join(path.resolve(destinationDir), ".meshdrop");
  return {
    tempFilePath: path.join(stateDir, `${transferId}.part`),
    manifestPath: path.join(stateDir, `${transferId}.meshdrop.json`),
  };
}

/**
 * Atomically writes a manifest file (write to .tmp, fsync, rename) so a crash
 * mid-persist never leaves a truncated JSON manifest on disk.
 */
export async function saveManifestAtomic(
  manifestPath: string,
  manifest: TransferManifest,
): Promise<void> {
  const dir = path.dirname(manifestPath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${manifestPath}.${process.pid}.tmp`;
  const data = JSON.stringify(manifest, null, 2);

  const fh = await fsp.open(tmpPath, "w");
  try {
    await fh.writeFile(data, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fsp.rename(tmpPath, manifestPath);
}

export async function loadManifest(manifestPath: string): Promise<TransferManifest | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(manifestPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const obj = parsed as Partial<TransferManifest>;

  if (
    obj.v !== PROTOCOL_VERSION ||
    !isValidTransferId(obj.transferId) ||
    typeof obj.fileName !== "string" ||
    typeof obj.fileSize !== "number" ||
    !isValidSha256(obj.fileSha256) ||
    typeof obj.chunkSize !== "number" ||
    typeof obj.totalChunks !== "number" ||
    typeof obj.tempFilePath !== "string" ||
    typeof obj.finalFilePath !== "string" ||
    typeof obj.completedChunks !== "object" ||
    obj.completedChunks === null
  ) {
    return null;
  }

  return obj as TransferManifest;
}

export interface ReconcileResult {
  validChunks: number[];
  invalidatedChunks: number[];
}

/**
 * Revalidates persisted chunk completion metadata against the actual temporary file on disk.
 * Any chunk whose byte range exceeds the temp file or whose on-disk SHA-256 does not match
 * the persisted digest is removed from `manifest.completedChunks`.
 */
export async function reconcileManifestWithTempFile(
  manifest: TransferManifest,
  highWaterMark: number = DEFAULT_STREAM_HIGH_WATER_MARK,
): Promise<ReconcileResult> {
  const validChunks: number[] = [];
  const invalidatedChunks: number[] = [];

  let stat: fs.Stats;
  try {
    stat = await fsp.stat(manifest.tempFilePath);
  } catch {
    // Temp file is gone — nothing can be trusted as completed.
    for (const key of Object.keys(manifest.completedChunks)) {
      invalidatedChunks.push(Number(key));
      delete manifest.completedChunks[key];
    }
    return { validChunks, invalidatedChunks };
  }

  const fh = await fsp.open(manifest.tempFilePath, "r");
  try {
    for (const [key, expectedHash] of Object.entries(manifest.completedChunks)) {
      const idx = Number(key);
      if (!Number.isInteger(idx) || idx < 0 || idx >= manifest.totalChunks || !isValidSha256(expectedHash)) {
        invalidatedChunks.push(idx);
        delete manifest.completedChunks[key];
        continue;
      }

      const { offset, length } = computeChunkRange(manifest.fileSize, manifest.chunkSize, idx);
      if (offset + length > stat.size) {
        invalidatedChunks.push(idx);
        delete manifest.completedChunks[key];
        continue;
      }

      try {
        const actualHash = await sha256FileHandleRange(fh, offset, length, highWaterMark);
        if (actualHash === expectedHash) {
          validChunks.push(idx);
        } else {
          invalidatedChunks.push(idx);
          delete manifest.completedChunks[key];
        }
      } catch {
        invalidatedChunks.push(idx);
        delete manifest.completedChunks[key];
      }
    }
  } finally {
    await fh.close();
  }

  validChunks.sort((a, b) => a - b);
  return { validChunks, invalidatedChunks };
}

export async function removeTransferState(tempFilePath: string, manifestPath: string): Promise<void> {
  await Promise.all([
    fsp.rm(tempFilePath, { force: true }),
    fsp.rm(manifestPath, { force: true }),
  ]);
}
