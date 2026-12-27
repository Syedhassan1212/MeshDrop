import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_CONCURRENCY,
  DEFAULT_MAX_RETRIES,
  type TransferMode,
} from "../../../../packages/protocol/src/index.js";
import { createLogger, sendFile } from "../../../../packages/transfer/src/index.js";
import { getNumberFlag, getStringFlag } from "../config/cli.js";

export async function runSender(flags: Record<string, string | boolean>): Promise<void> {
  const filePath = getStringFlag(flags, "file");
  if (!filePath) {
    throw new Error("Missing required flag --file <path>");
  }

  const host = getStringFlag(flags, "host", "127.0.0.1")!;
  const port = getNumberFlag(flags, "port", 7777);
  const remoteFileName = getStringFlag(flags, "name");
  const transferId = getStringFlag(flags, "id");
  const modeRaw = getStringFlag(flags, "mode", "chunked")!;
  if (modeRaw !== "stream" && modeRaw !== "chunked") {
    throw new Error(`Invalid --mode '${modeRaw}'. Expected 'stream' or 'chunked'.`);
  }
  const mode: TransferMode = modeRaw;

  const chunkSizeBytes = getNumberFlag(flags, "chunk-size-mb", DEFAULT_CHUNK_SIZE / (1024 * 1024)) * 1024 * 1024;
  const concurrency = getNumberFlag(flags, "concurrency", DEFAULT_CONCURRENCY);
  const hwmKb = getNumberFlag(flags, "hwm-kb", 64);
  const maxRetries = getNumberFlag(flags, "retries", DEFAULT_MAX_RETRIES);

  const logger = createLogger("sender", flags["debug"] ? "debug" : "info");
  const result = await sendFile({
    host,
    port,
    filePath,
    ...(remoteFileName !== undefined ? { remoteFileName } : {}),
    ...(transferId !== undefined ? { transferId } : {}),
    mode,
    chunkSize: Math.floor(chunkSizeBytes),
    concurrency: Math.floor(concurrency),
    highWaterMark: Math.floor(hwmKb * 1024),
    maxRetries: Math.floor(maxRetries),
    logger,
  });

  console.log("\nTransfer summary:");
  console.log(`  transferId : ${result.transferId}`);
  console.log(`  file       : ${result.fileName} (${result.fileSize} bytes)`);
  console.log(`  mode       : ${result.mode} (concurrency=${result.concurrency}, chunkSize=${result.chunkSize})`);
  console.log(`  resumed    : ${result.resumed} (skipped ${result.skippedChunks}/${result.totalChunks} chunks)`);
  console.log(`  duration   : ${result.durationMs.toFixed(2)} ms`);
  console.log(`  throughput : ${result.throughputMBps.toFixed(2)} MB/s`);
  console.log(`  retries    : ${result.retryCount} (failed attempts=${result.failedChunkAttempts})`);
  console.log(`  sha256     : ${result.sha256}`);
  console.log(`  verified   : ${result.verified}`);
}
