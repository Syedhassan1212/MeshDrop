import path from "node:path";
import fs from "node:fs";
import {
  MAX_CHUNK_SIZE_BYTES,
  MAX_FILENAME_LENGTH,
  MAX_FILE_SIZE_BYTES,
  MAX_TOTAL_CHUNKS,
  PROTOCOL_VERSION,
  type ControlMessage,
  type ErrorCode,
} from "./messages.js";

const TRANSFER_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export class ProtocolValidationError extends Error {
  public readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "ProtocolValidationError";
    this.code = code;
  }
}

export function isValidTransferId(value: unknown): value is string {
  return typeof value === "string" && TRANSFER_ID_RE.test(value);
}

export function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_RE.test(value);
}

export function isNonNegativeSafeInt(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

export function isPositiveSafeInt(value: unknown): value is number {
  return isNonNegativeSafeInt(value) && value > 0;
}

/**
 * Validates and restricts a remote-supplied filename to a single safe path segment.
 * Rejects path traversal, separators, drive letters, null bytes, and control chars.
 */
export function validateFileName(rawName: unknown): string {
  if (typeof rawName !== "string" || rawName.length === 0) {
    throw new ProtocolValidationError("INVALID_PATH", "Filename must be a non-empty string");
  }
  if (rawName.length > MAX_FILENAME_LENGTH) {
    throw new ProtocolValidationError(
      "INVALID_PATH",
      `Filename exceeds maximum length of ${MAX_FILENAME_LENGTH}`,
    );
  }
  if (CONTROL_CHARS_RE.test(rawName)) {
    throw new ProtocolValidationError("INVALID_PATH", "Filename contains control characters");
  }
  if (rawName.includes("/") || rawName.includes("\\")) {
    throw new ProtocolValidationError("INVALID_PATH", "Filename must not contain path separators");
  }
  if (WINDOWS_DRIVE_RE.test(rawName)) {
    throw new ProtocolValidationError("INVALID_PATH", "Filename must not contain a drive prefix");
  }
  if (rawName === "." || rawName === "..") {
    throw new ProtocolValidationError("INVALID_PATH", "Filename must not be '.' or '..'");
  }
  if (rawName.includes("..")) {
    throw new ProtocolValidationError("INVALID_PATH", "Filename must not contain '..'");
  }
  if (path.basename(rawName) !== rawName) {
    throw new ProtocolValidationError("INVALID_PATH", "Filename must be a single path segment");
  }
  return rawName;
}

/**
 * Resolves a remote-supplied filename strictly within baseDir.
 * Creates baseDir if it does not exist yet.
 * Throws ProtocolValidationError("INVALID_PATH") if the resolved path escapes baseDir.
 */
export function resolveSafeDestination(baseDir: string, rawFileName: unknown): string {
  const safeName = validateFileName(rawFileName);
  const resolvedBase = path.resolve(baseDir);
  fs.mkdirSync(resolvedBase, { recursive: true });
  const realBase = fs.realpathSync(resolvedBase);
  const target = path.resolve(realBase, safeName);

  if (!target.startsWith(realBase + path.sep)) {
    throw new ProtocolValidationError(
      "INVALID_PATH",
      "Resolved destination escapes configured directory",
    );
  }
  return target;
}

export function expectedChunkCount(fileSize: number, chunkSize: number): number {
  if (fileSize === 0) return 0;
  return Math.ceil(fileSize / chunkSize);
}

export function computeChunkRange(
  fileSize: number,
  chunkSize: number,
  chunkIndex: number,
): { offset: number; length: number } {
  const totalChunks = expectedChunkCount(fileSize, chunkSize);
  if (chunkIndex < 0 || chunkIndex >= totalChunks) {
    throw new ProtocolValidationError(
      "INVALID_CHUNK",
      `Chunk index ${chunkIndex} out of bounds for ${totalChunks} chunks`,
    );
  }
  const offset = chunkIndex * chunkSize;
  const length = Math.min(chunkSize, fileSize - offset);
  return { offset, length };
}

function asRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new ProtocolValidationError("INVALID_MESSAGE", "Message must be a JSON object");
  }
  return input as Record<string, unknown>;
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string") {
    throw new ProtocolValidationError("INVALID_MESSAGE", `Field '${key}' must be a string`);
  }
  return val;
}

function requireBoolean(obj: Record<string, unknown>, key: string): boolean {
  const val = obj[key];
  if (typeof val !== "boolean") {
    throw new ProtocolValidationError("INVALID_MESSAGE", `Field '${key}' must be a boolean`);
  }
  return val;
}

const VALID_ERROR_CODES = new Set<string>([
  "INVALID_MESSAGE",
  "UNSUPPORTED_VERSION",
  "INVALID_PATH",
  "INVALID_METADATA",
  "INVALID_CHUNK",
  "CHECKSUM_MISMATCH",
  "TRANSFER_NOT_FOUND",
  "TRANSFER_CANCELLED",
  "IO_ERROR",
  "NETWORK_ERROR",
  "BUSY",
  "INTERNAL_ERROR",
]);

function requireErrorCode(obj: Record<string, unknown>, key: string): ErrorCode {
  const val = requireString(obj, key);
  if (!VALID_ERROR_CODES.has(val)) {
    throw new ProtocolValidationError("INVALID_MESSAGE", `Unknown error code '${val}'`);
  }
  return val as ErrorCode;
}

export function validateControlMessage(input: unknown): ControlMessage {
  const obj = asRecord(input);
  if (obj["v"] !== PROTOCOL_VERSION) {
    throw new ProtocolValidationError(
      "UNSUPPORTED_VERSION",
      `Unsupported protocol version: ${String(obj["v"])}`,
    );
  }
  const type = requireString(obj, "type");
  const transferId = obj["transferId"];
  if (!isValidTransferId(transferId)) {
    throw new ProtocolValidationError("INVALID_METADATA", "Invalid transferId format");
  }

  switch (type) {
    case "TRANSFER_INIT": {
      const fileName = validateFileName(obj["fileName"]);
      const fileSize = obj["fileSize"];
      if (!isNonNegativeSafeInt(fileSize) || fileSize > MAX_FILE_SIZE_BYTES) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid fileSize");
      }
      const fileSha256 = obj["fileSha256"];
      if (!isValidSha256(fileSha256)) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid fileSha256");
      }
      const mode = obj["mode"];
      if (mode !== "stream" && mode !== "chunked") {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid transfer mode");
      }
      const chunkSize = obj["chunkSize"];
      if (!isPositiveSafeInt(chunkSize) || chunkSize > MAX_CHUNK_SIZE_BYTES) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid chunkSize");
      }
      const totalChunks = obj["totalChunks"];
      if (!isNonNegativeSafeInt(totalChunks) || totalChunks > MAX_TOTAL_CHUNKS) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid totalChunks");
      }
      if (mode === "chunked") {
        const expected = expectedChunkCount(fileSize, chunkSize);
        if (totalChunks !== expected) {
          throw new ProtocolValidationError(
            "INVALID_METADATA",
            `totalChunks mismatch: got ${totalChunks}, expected ${expected}`,
          );
        }
      } else if (totalChunks !== (fileSize === 0 ? 0 : 1)) {
        throw new ProtocolValidationError(
          "INVALID_METADATA",
          "Stream mode expects totalChunks to be 0 for empty files or 1 otherwise",
        );
      }
      const concurrency = obj["concurrency"];
      if (!isPositiveSafeInt(concurrency) || concurrency > 64) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid concurrency");
      }
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        fileName,
        fileSize,
        fileSha256,
        mode,
        chunkSize,
        totalChunks,
        concurrency,
      };
    }

    case "TRANSFER_ACCEPT": {
      const resumed = requireBoolean(obj, "resumed");
      const rawCompleted = obj["completedChunks"];
      if (!Array.isArray(rawCompleted) || rawCompleted.length > MAX_TOTAL_CHUNKS) {
        throw new ProtocolValidationError("INVALID_MESSAGE", "Invalid completedChunks array");
      }
      const completedChunks: number[] = [];
      for (const idx of rawCompleted) {
        if (!isNonNegativeSafeInt(idx)) {
          throw new ProtocolValidationError("INVALID_CHUNK", "Invalid chunk index in completedChunks");
        }
        completedChunks.push(idx);
      }
      const acceptedChunkSize = obj["acceptedChunkSize"];
      if (!isPositiveSafeInt(acceptedChunkSize) || acceptedChunkSize > MAX_CHUNK_SIZE_BYTES) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid acceptedChunkSize");
      }
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        resumed,
        completedChunks,
        acceptedChunkSize,
      };
    }

    case "TRANSFER_REJECT": {
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        code: requireErrorCode(obj, "code"),
        message: requireString(obj, "message"),
      };
    }

    case "CHUNK_META": {
      const chunkIndex = obj["chunkIndex"];
      const offset = obj["offset"];
      const length = obj["length"];
      const sha256 = obj["sha256"];
      if (!isNonNegativeSafeInt(chunkIndex)) {
        throw new ProtocolValidationError("INVALID_CHUNK", "Invalid chunkIndex");
      }
      if (!isNonNegativeSafeInt(offset)) {
        throw new ProtocolValidationError("INVALID_CHUNK", "Invalid chunk offset");
      }
      if (!isPositiveSafeInt(length) || length > MAX_CHUNK_SIZE_BYTES) {
        throw new ProtocolValidationError("INVALID_CHUNK", "Invalid chunk length");
      }
      if (!isValidSha256(sha256)) {
        throw new ProtocolValidationError("INVALID_CHUNK", "Invalid chunk sha256");
      }
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        chunkIndex,
        offset,
        length,
        sha256,
      };
    }

    case "CHUNK_ACK": {
      const chunkIndex = obj["chunkIndex"];
      if (!isNonNegativeSafeInt(chunkIndex)) {
        throw new ProtocolValidationError("INVALID_CHUNK", "Invalid chunkIndex in CHUNK_ACK");
      }
      const status = obj["status"];
      if (status !== "ok" && status !== "duplicate" && status !== "error") {
        throw new ProtocolValidationError("INVALID_MESSAGE", "Invalid CHUNK_ACK status");
      }
      const code = obj["code"] !== undefined ? requireErrorCode(obj, "code") : undefined;
      const message = obj["message"] !== undefined ? requireString(obj, "message") : undefined;
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        chunkIndex,
        status,
        ...(code !== undefined ? { code } : {}),
        ...(message !== undefined ? { message } : {}),
      };
    }

    case "TRANSFER_COMPLETE": {
      const fileSha256 = obj["fileSha256"];
      if (!isValidSha256(fileSha256)) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid fileSha256");
      }
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        fileSha256,
      };
    }

    case "TRANSFER_VERIFIED": {
      const ok = requireBoolean(obj, "ok");
      const actualSha256 = obj["actualSha256"];
      if (!isValidSha256(actualSha256)) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid actualSha256");
      }
      const bytesReceived = obj["bytesReceived"];
      const durationMs = obj["durationMs"];
      if (!isNonNegativeSafeInt(bytesReceived)) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid bytesReceived");
      }
      if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
        throw new ProtocolValidationError("INVALID_METADATA", "Invalid durationMs");
      }
      const error = obj["error"] !== undefined ? requireString(obj, "error") : undefined;
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        ok,
        actualSha256,
        bytesReceived,
        durationMs,
        ...(error !== undefined ? { error } : {}),
      };
    }

    case "TRANSFER_ERROR": {
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        code: requireErrorCode(obj, "code"),
        message: requireString(obj, "message"),
        fatal: requireBoolean(obj, "fatal"),
      };
    }

    case "TRANSFER_CANCEL": {
      return {
        v: PROTOCOL_VERSION,
        type,
        transferId,
        reason: requireString(obj, "reason"),
      };
    }

    default:
      throw new ProtocolValidationError("INVALID_MESSAGE", `Unknown message type '${type}'`);
  }
}
