export const PROTOCOL_VERSION = 1 as const;

export const DEFAULT_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_STREAM_HIGH_WATER_MARK = 64 * 1024; // 64 KiB
export const DEFAULT_CONCURRENCY = 1;
export const MAX_BENCHMARK_CONCURRENCY = 16;
export const DEFAULT_MAX_RETRIES = 3;

export const MAX_CONTROL_MESSAGE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_FILE_SIZE_BYTES = Number.MAX_SAFE_INTEGER;
export const MAX_CHUNK_SIZE_BYTES = 64 * 1024 * 1024; // 64 MiB hard cap
export const MAX_TOTAL_CHUNKS = 1_000_000;
export const MAX_FILENAME_LENGTH = 255;

export type TransferMode = "stream" | "chunked";

export type ErrorCode =
  | "INVALID_MESSAGE"
  | "UNSUPPORTED_VERSION"
  | "INVALID_PATH"
  | "INVALID_METADATA"
  | "INVALID_CHUNK"
  | "CHECKSUM_MISMATCH"
  | "TRANSFER_NOT_FOUND"
  | "TRANSFER_CANCELLED"
  | "IO_ERROR"
  | "NETWORK_ERROR"
  | "BUSY"
  | "INTERNAL_ERROR";

export interface BaseMessage {
  v: typeof PROTOCOL_VERSION;
  type: string;
  transferId: string;
}

export interface TransferInitMessage extends BaseMessage {
  type: "TRANSFER_INIT";
  fileName: string;
  fileSize: number;
  fileSha256: string;
  mode: TransferMode;
  chunkSize: number;
  totalChunks: number;
  concurrency: number;
}

export interface TransferAcceptMessage extends BaseMessage {
  type: "TRANSFER_ACCEPT";
  resumed: boolean;
  completedChunks: number[];
  acceptedChunkSize: number;
}

export interface TransferRejectMessage extends BaseMessage {
  type: "TRANSFER_REJECT";
  code: ErrorCode;
  message: string;
}

/**
 * Sent on a data connection immediately before the raw binary payload bytes.
 * For mode="stream", offset is 0, chunkIndex is 0, and length equals fileSize.
 * For mode="chunked", offset is chunkIndex * chunkSize and length is the exact byte count for that chunk.
 */
export interface ChunkMetaMessage extends BaseMessage {
  type: "CHUNK_META";
  chunkIndex: number;
  offset: number;
  length: number;
  sha256: string;
}

export interface ChunkAckMessage extends BaseMessage {
  type: "CHUNK_ACK";
  chunkIndex: number;
  status: "ok" | "duplicate" | "error";
  code?: ErrorCode;
  message?: string;
}

export interface TransferCompleteMessage extends BaseMessage {
  type: "TRANSFER_COMPLETE";
  fileSha256: string;
}

export interface TransferVerifiedMessage extends BaseMessage {
  type: "TRANSFER_VERIFIED";
  ok: boolean;
  actualSha256: string;
  bytesReceived: number;
  durationMs: number;
  error?: string;
}

export interface TransferErrorMessage extends BaseMessage {
  type: "TRANSFER_ERROR";
  code: ErrorCode;
  message: string;
  fatal: boolean;
}

export interface TransferCancelMessage extends BaseMessage {
  type: "TRANSFER_CANCEL";
  reason: string;
}

export type ControlMessage =
  | TransferInitMessage
  | TransferAcceptMessage
  | TransferRejectMessage
  | ChunkMetaMessage
  | ChunkAckMessage
  | TransferCompleteMessage
  | TransferVerifiedMessage
  | TransferErrorMessage
  | TransferCancelMessage;
