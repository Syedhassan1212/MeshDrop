import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import {
  computeChunkRange,
  DEFAULT_STREAM_HIGH_WATER_MARK,
  FrameReader,
  PROTOCOL_VERSION,
  ProtocolValidationError,
  resolveSafeDestination,
  sendMessage,
  type ChunkMetaMessage,
  type ErrorCode,
  type TransferInitMessage,
} from "../../../protocol/src/index.js";
import { sha256File } from "../integrity/hash.js";
import { createLogger, type Logger } from "../logger.js";
import {
  getTransferPaths,
  loadManifest,
  reconcileManifestWithTempFile,
  removeTransferState,
  saveManifestAtomic,
  type TransferManifest,
} from "../persistence/manifest.js";

export interface ReceiverOptions {
  host?: string;
  port?: number;
  destinationDir: string;
  highWaterMark?: number;
  logger?: Logger;
  /** Optional hook called after each chunk is verified and persisted. Useful for testing recovery. */
  onChunkStored?: (info: { transferId: string; chunkIndex: number; completedCount: number }) => void;
  /** Optional hook to reject/corrupt a chunk once in tests. */
  onBeforeChunkAck?: (info: { transferId: string; chunkIndex: number }) => "ok" | "fail" | void;
}

interface ActiveTransfer {
  manifest: TransferManifest;
  manifestPath: string;
  fileHandle: fsp.FileHandle | null;
  startedAtMs: number;
  completedSet: Set<number>;
  /** Serializes manifest persistence to avoid race conditions across concurrent workers. */
  persistChain: Promise<void>;
  finalized: boolean;
  cancelled: boolean;
  openCount: number;
}

export class MeshDropReceiver {
  private readonly host: string;
  private readonly port: number;
  private readonly destinationDir: string;
  private readonly highWaterMark: number;
  private readonly logger: Logger;
  private readonly onChunkStored: ReceiverOptions["onChunkStored"];
  private readonly onBeforeChunkAck: ReceiverOptions["onBeforeChunkAck"];

  private server: net.Server | null = null;
  private readonly transfers = new Map<string, ActiveTransfer>();
  private readonly sockets = new Set<net.Socket>();
  private actualPort = 0;

  constructor(options: ReceiverOptions) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 7777;
    this.destinationDir = path.resolve(options.destinationDir);
    this.highWaterMark = options.highWaterMark ?? DEFAULT_STREAM_HIGH_WATER_MARK;
    this.logger = options.logger ?? createLogger("receiver");
    this.onChunkStored = options.onChunkStored;
    this.onBeforeChunkAck = options.onBeforeChunkAck;
  }

  public getPort(): number {
    return this.actualPort;
  }

  public getHost(): string {
    return this.host;
  }

  public async start(): Promise<void> {
    await fsp.mkdir(this.destinationDir, { recursive: true });
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.setNoDelay(true);
      socket.on("close", () => {
        this.sockets.delete(socket);
      });
      socket.on("error", (err) => {
        this.logger.warn("socket_error", { error: err.message });
      });
      this.handleConnection(socket).catch((err) => {
        this.logger.error("connection_handler_error", {
          error: err instanceof Error ? err.message : String(err),
        });
        if (!socket.destroyed) socket.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.port, this.host, () => {
        this.server!.removeListener("error", reject);
        const addr = this.server!.address();
        if (addr && typeof addr === "object") {
          this.actualPort = addr.port;
        }
        resolve();
      });
    });

    this.logger.info("server_listening", {
      host: this.host,
      port: this.actualPort,
      destinationDir: this.destinationDir,
    });
  }

  public async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    for (const active of this.transfers.values()) {
      await active.persistChain.catch(() => {});
      if (active.fileHandle) {
        await active.fileHandle.close().catch(() => {});
        active.fileHandle = null;
      }
    }
    this.transfers.clear();

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    this.logger.info("server_stopped");
  }

  private async handleConnection(socket: net.Socket): Promise<void> {
    const reader = new FrameReader(socket);
    let firstMsg;
    try {
      firstMsg = await reader.readMessage();
    } catch (err) {
      const code: ErrorCode =
        err instanceof ProtocolValidationError ? err.code : "INVALID_MESSAGE";
      this.logger.warn("invalid_initial_message", {
        error: err instanceof Error ? err.message : String(err),
        code,
      });
      if (!socket.destroyed && socket.writable) {
        await sendMessage(socket, {
          v: PROTOCOL_VERSION,
          type: "TRANSFER_ERROR",
          transferId: "unknown_id",
          code,
          message: err instanceof Error ? err.message : "Invalid message",
          fatal: true,
        }).catch(() => {});
      }
      socket.end();
      return;
    }

    if (firstMsg.type === "TRANSFER_INIT") {
      await this.handleControlConnection(socket, reader, firstMsg);
      return;
    }

    if (firstMsg.type === "CHUNK_META") {
      await this.handleDataConnection(socket, reader, firstMsg);
      return;
    }

    await sendMessage(socket, {
      v: PROTOCOL_VERSION,
      type: "TRANSFER_ERROR",
      transferId: firstMsg.transferId,
      code: "INVALID_MESSAGE",
      message: `Unexpected initial message type '${firstMsg.type}'`,
      fatal: true,
    }).catch(() => {});
    socket.end();
  }

  private async getOrCreateTransfer(init: TransferInitMessage): Promise<{
    active: ActiveTransfer;
    resumed: boolean;
    completedChunks: number[];
  }> {
    const finalFilePath = resolveSafeDestination(this.destinationDir, init.fileName);
    const { tempFilePath, manifestPath } = getTransferPaths(
      this.destinationDir,
      init.transferId,
      finalFilePath,
    );
    await fsp.mkdir(path.dirname(tempFilePath), { recursive: true });

    // Reuse in-memory active transfer if still open
    const existingActive = this.transfers.get(init.transferId);
    if (existingActive && !existingActive.finalized) {
      if (
        existingActive.manifest.fileSize !== init.fileSize ||
        existingActive.manifest.fileSha256 !== init.fileSha256 ||
        existingActive.manifest.chunkSize !== init.chunkSize
      ) {
        throw new ProtocolValidationError(
          "INVALID_METADATA",
          "Transfer metadata conflicts with existing active transfer",
        );
      }
      const completed = Array.from(existingActive.completedSet).sort((a, b) => a - b);
      return { active: existingActive, resumed: completed.length > 0, completedChunks: completed };
    }

    // Attempt recovery from persisted manifest (chunked mode)
    let resumed = false;
    let completedChunks: number[] = [];
    let manifest: TransferManifest | null = null;

    if (init.mode === "chunked") {
      const persisted = await loadManifest(manifestPath);
      if (
        persisted &&
        persisted.fileSize === init.fileSize &&
        persisted.fileSha256 === init.fileSha256 &&
        persisted.chunkSize === init.chunkSize &&
        persisted.totalChunks === init.totalChunks
      ) {
        persisted.finalFilePath = finalFilePath;
        persisted.tempFilePath = tempFilePath;
        const reconciled = await reconcileManifestWithTempFile(persisted, this.highWaterMark);
        completedChunks = reconciled.validChunks;
        resumed = completedChunks.length > 0;
        manifest = persisted;
        manifest.updatedAt = new Date().toISOString();
        await saveManifestAtomic(manifestPath, manifest);

        this.logger.info("transfer_reconciled", {
          transferId: init.transferId,
          validChunks: reconciled.validChunks.length,
          invalidatedChunks: reconciled.invalidatedChunks.length,
        });
      }
    }

    if (!manifest) {
      manifest = {
        v: PROTOCOL_VERSION,
        transferId: init.transferId,
        fileName: init.fileName,
        fileSize: init.fileSize,
        fileSha256: init.fileSha256,
        chunkSize: init.chunkSize,
        totalChunks: init.totalChunks,
        tempFilePath,
        finalFilePath,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedChunks: {},
      };

      // Open/create fresh temp file
      const fh = await fsp.open(tempFilePath, "w+");
      await fh.close();

      if (init.mode === "chunked") {
        await saveManifestAtomic(manifestPath, manifest);
      }
    }

    // Open temp file for random-access non-overlapping writes without truncating existing data
    let fileHandle: fsp.FileHandle | null = null;
    if (init.fileSize > 0) {
      const flags = fs.existsSync(tempFilePath) ? "r+" : "w+";
      fileHandle = await fsp.open(tempFilePath, flags);
    }

    const active: ActiveTransfer = {
      manifest,
      manifestPath,
      fileHandle,
      startedAtMs: performance.now(),
      completedSet: new Set(completedChunks),
      persistChain: Promise.resolve(),
      finalized: false,
      cancelled: false,
      openCount: 0,
    };

    this.transfers.set(init.transferId, active);
    return { active, resumed, completedChunks };
  }

  private persistChunkCompleted(
    active: ActiveTransfer,
    chunkIndex: number,
    sha256: string,
  ): Promise<void> {
    active.manifest.completedChunks[String(chunkIndex)] = sha256;
    active.manifest.updatedAt = new Date().toISOString();
    active.completedSet.add(chunkIndex);

    const persistTask = active.persistChain.then(async () => {
      await saveManifestAtomic(active.manifestPath, active.manifest);
    });
    active.persistChain = persistTask.catch((err) => {
      this.logger.error("manifest_persist_failed", {
        transferId: active.manifest.transferId,
        error: err instanceof Error ? err.message : String(err),
      });
    });
    return persistTask;
  }

  private async handleControlConnection(
    socket: net.Socket,
    reader: FrameReader,
    init: TransferInitMessage,
  ): Promise<void> {
    let active: ActiveTransfer;
    let resumed: boolean;
    let completedChunks: number[];

    try {
      const state = await this.getOrCreateTransfer(init);
      active = state.active;
      resumed = state.resumed;
      completedChunks = state.completedChunks;
    } catch (err) {
      const code: ErrorCode =
        err instanceof ProtocolValidationError ? err.code : "IO_ERROR";
      await sendMessage(socket, {
        v: PROTOCOL_VERSION,
        type: "TRANSFER_REJECT",
        transferId: init.transferId,
        code,
        message: err instanceof Error ? err.message : "Transfer rejected",
      }).catch(() => {});
      socket.end();
      return;
    }

    this.logger.info("transfer_accepted", {
      transferId: init.transferId,
      fileName: init.fileName,
      fileSize: init.fileSize,
      mode: init.mode,
      chunkSize: init.chunkSize,
      totalChunks: init.totalChunks,
      resumed,
      completedCount: completedChunks.length,
    });

    await sendMessage(socket, {
      v: PROTOCOL_VERSION,
      type: "TRANSFER_ACCEPT",
      transferId: init.transferId,
      resumed,
      completedChunks,
      acceptedChunkSize: init.chunkSize,
    });

    try {
      while (!socket.destroyed && !active.finalized && !active.cancelled) {
        let msg;
        try {
          msg = await reader.readMessage();
        } catch {
          // Control socket disconnected before completion — keep manifest/.part on disk for resume
          this.logger.warn("control_connection_closed", {
            transferId: init.transferId,
            completedChunks: active.completedSet.size,
            totalChunks: init.totalChunks,
          });
          break;
        }

        if (msg.type === "CHUNK_META") {
          await this.receiveChunkPayload(socket, reader, active, msg, init.mode === "stream");
        } else if (msg.type === "TRANSFER_COMPLETE") {
          await this.finalizeTransfer(socket, active, msg.fileSha256, init.mode === "stream");
          break;
        } else if (msg.type === "TRANSFER_CANCEL") {
          active.cancelled = true;
          this.logger.info("transfer_cancelled", {
            transferId: init.transferId,
            reason: msg.reason,
          });
          break;
        } else {
          await sendMessage(socket, {
            v: PROTOCOL_VERSION,
            type: "TRANSFER_ERROR",
            transferId: init.transferId,
            code: "INVALID_MESSAGE",
            message: `Unexpected control message '${msg.type}'`,
            fatal: true,
          }).catch(() => {});
          break;
        }
      }
    } finally {
      if (active.finalized) {
        this.transfers.delete(init.transferId);
      }
      if (!socket.destroyed) socket.end();
    }
  }

  private async handleDataConnection(
    socket: net.Socket,
    reader: FrameReader,
    firstChunk: ChunkMetaMessage,
  ): Promise<void> {
    let current: ChunkMetaMessage | null = firstChunk;

    try {
      while (current && !socket.destroyed) {
        const active = this.transfers.get(current.transferId);
        if (!active || active.finalized || active.cancelled) {
          await sendMessage(socket, {
            v: PROTOCOL_VERSION,
            type: "CHUNK_ACK",
            transferId: current.transferId,
            chunkIndex: current.chunkIndex,
            status: "error",
            code: "TRANSFER_NOT_FOUND",
            message: "Transfer is not active",
          }).catch(() => {});
          break;
        }

        active.openCount += 1;
        try {
          const ok = await this.receiveChunkPayload(socket, reader, active, current, false);
          if (!ok) {
            // Drain/close on fatal error
            break;
          }
        } finally {
          active.openCount -= 1;
        }

        // Read next chunk frame on this persistent worker connection, if any.
        try {
          const nextMsg = await reader.readMessage();
          if (nextMsg.type !== "CHUNK_META") {
            break;
          }
          current = nextMsg;
        } catch {
          // Normal EOF when worker finishes
          break;
        }
      }
    } finally {
      if (!socket.destroyed) socket.end();
    }
  }

  private async receiveChunkPayload(
    socket: net.Socket,
    reader: FrameReader,
    active: ActiveTransfer,
    meta: ChunkMetaMessage,
    isStreamMode: boolean,
  ): Promise<boolean> {
    const { manifest } = active;

    // Validate chunk bounds strictly against transfer metadata
    if (isStreamMode) {
      if (meta.chunkIndex !== 0 || meta.offset !== 0 || meta.length !== manifest.fileSize) {
        await sendMessage(socket, {
          v: PROTOCOL_VERSION,
          type: "CHUNK_ACK",
          transferId: meta.transferId,
          chunkIndex: meta.chunkIndex,
          status: "error",
          code: "INVALID_CHUNK",
          message: "Stream payload range does not match fileSize",
        }).catch(() => {});
        return false;
      }
    } else {
      let expectedRange;
      try {
        expectedRange = computeChunkRange(manifest.fileSize, manifest.chunkSize, meta.chunkIndex);
      } catch (err) {
        await sendMessage(socket, {
          v: PROTOCOL_VERSION,
          type: "CHUNK_ACK",
          transferId: meta.transferId,
          chunkIndex: meta.chunkIndex,
          status: "error",
          code: "INVALID_CHUNK",
          message: err instanceof Error ? err.message : "Invalid chunk index",
        }).catch(() => {});
        return false;
      }

      if (meta.offset !== expectedRange.offset || meta.length !== expectedRange.length) {
        await sendMessage(socket, {
          v: PROTOCOL_VERSION,
          type: "CHUNK_ACK",
          transferId: meta.transferId,
          chunkIndex: meta.chunkIndex,
          status: "error",
          code: "INVALID_CHUNK",
          message: "Chunk offset or length does not match expected range",
        }).catch(() => {});
        return false;
      }
    }

    const isDuplicate = active.completedSet.has(meta.chunkIndex);
    const hash = crypto.createHash("sha256");
    let writePos = meta.offset;
    const fh = active.fileHandle;

    if (!isDuplicate && !fh) {
      await sendMessage(socket, {
        v: PROTOCOL_VERSION,
        type: "CHUNK_ACK",
        transferId: meta.transferId,
        chunkIndex: meta.chunkIndex,
        status: "error",
        code: "IO_ERROR",
        message: "Destination file handle is not open",
      }).catch(() => {});
      return false;
    }

    // Consume exact byte length from socket with backpressure while writing non-overlapping ranges
    await reader.consumeExactBytes(meta.length, async (buf) => {
      if (!isDuplicate && fh) {
        let written = 0;
        while (written < buf.byteLength) {
          const { bytesWritten } = await fh.write(buf, written, buf.byteLength - written, writePos);
          written += bytesWritten;
          writePos += bytesWritten;
        }
      }
      hash.update(buf);
    });

    if (isDuplicate) {
      this.logger.info("chunk_duplicate_ignored", {
        transferId: meta.transferId,
        chunkIndex: meta.chunkIndex,
      });
      await sendMessage(socket, {
        v: PROTOCOL_VERSION,
        type: "CHUNK_ACK",
        transferId: meta.transferId,
        chunkIndex: meta.chunkIndex,
        status: "duplicate",
      });
      return true;
    }

    const actualSha256 = hash.digest("hex");
    const testHook = this.onBeforeChunkAck?.({
      transferId: meta.transferId,
      chunkIndex: meta.chunkIndex,
    });

    if (testHook === "fail" || actualSha256 !== meta.sha256) {
      this.logger.warn("chunk_checksum_mismatch", {
        transferId: meta.transferId,
        chunkIndex: meta.chunkIndex,
        expected: meta.sha256,
        actual: actualSha256,
        injectedFailure: testHook === "fail",
      });
      await sendMessage(socket, {
        v: PROTOCOL_VERSION,
        type: "CHUNK_ACK",
        transferId: meta.transferId,
        chunkIndex: meta.chunkIndex,
        status: "error",
        code: "CHECKSUM_MISMATCH",
        message: testHook === "fail" ? "Simulated chunk failure" : "Chunk SHA-256 mismatch",
      });
      return true;
    }

    if (isStreamMode) {
      active.completedSet.add(0);
    } else {
      await this.persistChunkCompleted(active, meta.chunkIndex, actualSha256);
    }

    this.onChunkStored?.({
      transferId: meta.transferId,
      chunkIndex: meta.chunkIndex,
      completedCount: active.completedSet.size,
    });

    this.logger.debug("chunk_stored", {
      transferId: meta.transferId,
      chunkIndex: meta.chunkIndex,
      length: meta.length,
    });

    await sendMessage(socket, {
      v: PROTOCOL_VERSION,
      type: "CHUNK_ACK",
      transferId: meta.transferId,
      chunkIndex: meta.chunkIndex,
      status: "ok",
    });
    return true;
  }

  private async finalizeTransfer(
    socket: net.Socket,
    active: ActiveTransfer,
    expectedSha256: string,
    isStreamMode: boolean,
  ): Promise<void> {
    const { manifest } = active;
    await active.persistChain;

    if (manifest.fileSize > 0 && active.completedSet.size < manifest.totalChunks) {
      await sendMessage(socket, {
        v: PROTOCOL_VERSION,
        type: "TRANSFER_VERIFIED",
        transferId: manifest.transferId,
        ok: false,
        actualSha256: "0".repeat(64),
        bytesReceived: active.completedSet.size * manifest.chunkSize,
        durationMs: performance.now() - active.startedAtMs,
        error: `Missing chunks: received ${active.completedSet.size} of ${manifest.totalChunks}`,
      });
      return;
    }

    if (active.fileHandle) {
      await active.fileHandle.sync();
      await active.fileHandle.close();
      active.fileHandle = null;
    }

    // Re-hash the full assembled temp file on disk to guarantee byte-for-byte integrity
    const actualSha256 =
      manifest.fileSize === 0
        ? crypto.createHash("sha256").digest("hex")
        : await sha256File(manifest.tempFilePath, this.highWaterMark);

    const durationMs = performance.now() - active.startedAtMs;
    const shaMatches =
      actualSha256 === expectedSha256 && actualSha256 === manifest.fileSha256;

    if (!shaMatches) {
      this.logger.error("transfer_verification_failed", {
        transferId: manifest.transferId,
        expectedSha256: manifest.fileSha256,
        actualSha256,
      });
      await sendMessage(socket, {
        v: PROTOCOL_VERSION,
        type: "TRANSFER_VERIFIED",
        transferId: manifest.transferId,
        ok: false,
        actualSha256,
        bytesReceived: manifest.fileSize,
        durationMs,
        error: "Final SHA-256 verification failed",
      });
      return;
    }

    await fsp.mkdir(path.dirname(manifest.finalFilePath), { recursive: true });
    await fsp.rename(manifest.tempFilePath, manifest.finalFilePath);
    if (!isStreamMode) {
      await removeTransferState(manifest.tempFilePath, active.manifestPath);
    }
    active.finalized = true;

    this.logger.info("transfer_verified", {
      transferId: manifest.transferId,
      fileName: manifest.fileName,
      bytes: manifest.fileSize,
      durationMs: Math.round(durationMs * 100) / 100,
      sha256: actualSha256,
    });

    await sendMessage(socket, {
      v: PROTOCOL_VERSION,
      type: "TRANSFER_VERIFIED",
      transferId: manifest.transferId,
      ok: true,
      actualSha256,
      bytesReceived: manifest.fileSize,
      durationMs,
    });
  }
}
