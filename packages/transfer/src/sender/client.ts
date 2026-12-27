import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import {
  computeChunkRange,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_RETRIES,
  DEFAULT_STREAM_HIGH_WATER_MARK,
  expectedChunkCount,
  FrameReader,
  PROTOCOL_VERSION,
  sendMessage,
  type TransferMode,
} from "../../../protocol/src/index.js";
import { sha256File, sha256Range } from "../integrity/hash.js";
import { createLogger, type Logger } from "../logger.js";
import { ChunkQueue } from "../scheduler/queue.js";

export interface SendFileOptions {
  host: string;
  port: number;
  filePath: string;
  /** Optional override for the remote filename (defaults to path.basename(filePath)). */
  remoteFileName?: string;
  /** Optional explicit transferId so callers can resume an interrupted transfer. */
  transferId?: string;
  /** Transfer mode: 'stream' (Phase 1) or 'chunked' (Phase 2). Default: 'chunked'. */
  mode?: TransferMode;
  /** Chunk size in bytes for chunked mode. Default: 8 MiB. */
  chunkSize?: number;
  /** Number of concurrent TCP worker connections. Default: 1. */
  concurrency?: number;
  /** Node.js stream highWaterMark in bytes. Default: 64 KiB. */
  highWaterMark?: number;
  /** Max retries per failed chunk. Default: 3. */
  maxRetries?: number;
  /** Precomputed SHA-256 hex digest (optional optimization for repeated benchmarks). */
  precomputedSha256?: string;
  /** Optional abort signal to interrupt the transfer cleanly. */
  signal?: AbortSignal;
  /** Optional callback fired whenever a chunk is acknowledged. */
  onProgress?: (info: {
    transferId: string;
    completedChunks: number;
    totalChunks: number;
    bytesCompleted: number;
    totalBytes: number;
  }) => void;
  logger?: Logger;
}

export interface TransferResult {
  transferId: string;
  fileName: string;
  fileSize: number;
  mode: TransferMode;
  concurrency: number;
  chunkSize: number;
  totalChunks: number;
  resumed: boolean;
  skippedChunks: number;
  failedChunkAttempts: number;
  retryCount: number;
  durationMs: number;
  throughputMBps: number;
  sha256: string;
  verified: boolean;
  cpuUserMs: number;
  cpuSystemMs: number;
  peakRssBytes: number;
  peakHeapUsedBytes: number;
}

function connectSocket(host: string, port: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    socket.setNoDelay(true);
    const onError = (err: Error) => {
      socket.removeListener("connect", onConnect);
      reject(err);
    };
    const onConnect = () => {
      socket.removeListener("error", onError);
      resolve(socket);
    };
    socket.once("error", onError);
    socket.once("connect", onConnect);
  });
}

async function streamFileRangeToSocket(
  filePath: string,
  offset: number,
  length: number,
  socket: net.Socket,
  highWaterMark: number,
): Promise<void> {
  if (length === 0) return;
  const source = fs.createReadStream(filePath, {
    start: offset,
    end: offset + length - 1,
    highWaterMark,
  });
  await pipeline(source, socket, { end: false });
}

export async function sendFile(options: SendFileOptions): Promise<TransferResult> {
  const mode: TransferMode = options.mode ?? "chunked";
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
  const highWaterMark = options.highWaterMark ?? DEFAULT_STREAM_HIGH_WATER_MARK;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const logger = options.logger ?? createLogger("sender");

  const resolvedPath = path.resolve(options.filePath);
  const stat = await fsp.stat(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${resolvedPath}`);
  }

  const fileSize = stat.size;
  const fileName = options.remoteFileName ?? path.basename(resolvedPath);
  const transferId = options.transferId ?? crypto.randomUUID();
  const totalChunks = mode === "stream" ? (fileSize === 0 ? 0 : 1) : expectedChunkCount(fileSize, chunkSize);

  const startWall = performance.now();
  const startCpu = process.cpuUsage();
  let peakRssBytes = process.memoryUsage().rss;
  let peakHeapUsedBytes = process.memoryUsage().heapUsed;
  const sampleMemory = () => {
    const m = process.memoryUsage();
    if (m.rss > peakRssBytes) peakRssBytes = m.rss;
    if (m.heapUsed > peakHeapUsedBytes) peakHeapUsedBytes = m.heapUsed;
  };

  const fileSha256 =
    options.precomputedSha256 ??
    (fileSize === 0
      ? crypto.createHash("sha256").digest("hex")
      : await sha256File(resolvedPath, highWaterMark));
  sampleMemory();

  const controlSocket = await connectSocket(options.host, options.port);
  const controlReader = new FrameReader(controlSocket);

  let resumed = false;
  let skippedChunks = 0;
  let failedChunkAttempts = 0;
  let retryCount = 0;

  try {
    await sendMessage(controlSocket, {
      v: PROTOCOL_VERSION,
      type: "TRANSFER_INIT",
      transferId,
      fileName,
      fileSize,
      fileSha256,
      mode,
      chunkSize,
      totalChunks,
      concurrency: mode === "stream" ? 1 : concurrency,
    });

    const response = await controlReader.readMessage();
    if (response.type === "TRANSFER_REJECT") {
      throw new Error(`Transfer rejected (${response.code}): ${response.message}`);
    }
    if (response.type === "TRANSFER_ERROR") {
      throw new Error(`Transfer error (${response.code}): ${response.message}`);
    }
    if (response.type !== "TRANSFER_ACCEPT") {
      throw new Error(`Unexpected response to TRANSFER_INIT: ${response.type}`);
    }

    resumed = response.resumed;
    skippedChunks = response.completedChunks.length;

    logger.info("transfer_started", {
      transferId,
      fileName,
      fileSize,
      mode,
      chunkSize,
      totalChunks,
      concurrency: mode === "stream" ? 1 : concurrency,
      resumed,
      skippedChunks,
    });

    if (mode === "stream") {
      if (fileSize > 0) {
        await sendMessage(controlSocket, {
          v: PROTOCOL_VERSION,
          type: "CHUNK_META",
          transferId,
          chunkIndex: 0,
          offset: 0,
          length: fileSize,
          sha256: fileSha256,
        });

        await streamFileRangeToSocket(resolvedPath, 0, fileSize, controlSocket, highWaterMark);
        sampleMemory();

        const ack = await controlReader.readMessage();
        if (ack.type !== "CHUNK_ACK" || ack.status === "error") {
          throw new Error(
            `Stream transfer failed: ${ack.type === "CHUNK_ACK" ? ack.message ?? ack.code : ack.type}`,
          );
        }
      }
    } else if (fileSize > 0) {
      const queue = new ChunkQueue(totalChunks, response.completedChunks, maxRetries);
      const workerCount = Math.min(concurrency, Math.max(queue.getStats().pendingChunks, 0));

      const runWorker = async (workerId: number): Promise<void> => {
        let sock: net.Socket | null = null;
        let reader: FrameReader | null = null;

        const closeWorkerSocket = () => {
          if (reader) {
            reader.detach();
            reader = null;
          }
          if (sock) {
            sock.destroy();
            sock = null;
          }
        };

        try {
          while (!options.signal?.aborted) {
            const task = queue.next();
            if (!task) break;

            const { offset, length } = computeChunkRange(fileSize, chunkSize, task.chunkIndex);
            const chunkSha256 = await sha256Range(resolvedPath, offset, length, highWaterMark);
            sampleMemory();

            try {
              if (!sock || sock.destroyed) {
                sock = await connectSocket(options.host, options.port);
                reader = new FrameReader(sock);
              }

              await sendMessage(sock, {
                v: PROTOCOL_VERSION,
                type: "CHUNK_META",
                transferId,
                chunkIndex: task.chunkIndex,
                offset,
                length,
                sha256: chunkSha256,
              });

              await streamFileRangeToSocket(resolvedPath, offset, length, sock, highWaterMark);
              sampleMemory();

              const ack = await reader!.readMessage();
              if (ack.type === "CHUNK_ACK" && (ack.status === "ok" || ack.status === "duplicate")) {
                queue.markCompleted(task.chunkIndex);
                const stats = queue.getStats();
                options.onProgress?.({
                  transferId,
                  completedChunks: stats.completedChunks,
                  totalChunks,
                  bytesCompleted: Math.min(stats.completedChunks * chunkSize, fileSize),
                  totalBytes: fileSize,
                });
              } else {
                const reason =
                  ack.type === "CHUNK_ACK" ? ack.message ?? ack.code ?? "error" : ack.type;
                throw new Error(`Chunk ${task.chunkIndex} rejected: ${reason}`);
              }
            } catch (err) {
              const error = err instanceof Error ? err : new Error(String(err));
              const willRetry = queue.markFailed(task.chunkIndex, task.attempts, error);
              logger.warn("chunk_attempt_failed", {
                transferId,
                workerId,
                chunkIndex: task.chunkIndex,
                attempt: task.attempts,
                willRetry,
                error: error.message,
              });
              closeWorkerSocket();
            }
          }
        } finally {
          closeWorkerSocket();
        }
      };

      const workers: Promise<void>[] = [];
      for (let i = 0; i < workerCount; i++) {
        workers.push(runWorker(i));
      }
      await Promise.all(workers);

      const finalStats = queue.getStats();
      failedChunkAttempts = finalStats.failedChunkAttempts;
      retryCount = finalStats.retryCount;

      if (options.signal?.aborted) {
        throw new Error("Transfer aborted");
      }

      const fatalError = queue.getFatalError();
      if (fatalError) {
        throw fatalError;
      }
    }

    await sendMessage(controlSocket, {
      v: PROTOCOL_VERSION,
      type: "TRANSFER_COMPLETE",
      transferId,
      fileSha256,
    });

    const verifiedMsg = await controlReader.readMessage();
    if (verifiedMsg.type !== "TRANSFER_VERIFIED") {
      throw new Error(`Unexpected final message: ${verifiedMsg.type}`);
    }
    if (!verifiedMsg.ok || verifiedMsg.actualSha256 !== fileSha256) {
      throw new Error(
        `Transfer verification failed: ${verifiedMsg.error ?? "SHA-256 mismatch"}`,
      );
    }

    const durationMs = performance.now() - startWall;
    const cpuDelta = process.cpuUsage(startCpu);
    sampleMemory();

    const throughputMBps =
      durationMs > 0 ? fileSize / 1_000_000 / (durationMs / 1000) : 0;

    logger.info("transfer_completed", {
      transferId,
      fileName,
      fileSize,
      durationMs: Math.round(durationMs * 100) / 100,
      throughputMBps: Math.round(throughputMBps * 100) / 100,
      failedChunkAttempts,
      retryCount,
      verified: true,
    });

    return {
      transferId,
      fileName,
      fileSize,
      mode,
      concurrency: mode === "stream" ? 1 : concurrency,
      chunkSize,
      totalChunks,
      resumed,
      skippedChunks,
      failedChunkAttempts,
      retryCount,
      durationMs,
      throughputMBps,
      sha256: fileSha256,
      verified: true,
      cpuUserMs: cpuDelta.user / 1000,
      cpuSystemMs: cpuDelta.system / 1000,
      peakRssBytes,
      peakHeapUsedBytes,
    };
  } finally {
    controlReader.detach();
    if (!controlSocket.destroyed) {
      controlSocket.end();
    }
  }
}
