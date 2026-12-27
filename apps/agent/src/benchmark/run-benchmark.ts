import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CHUNK_SIZE, DEFAULT_STREAM_HIGH_WATER_MARK } from "../../../../packages/protocol/src/index.js";
import {
  createLogger,
  MeshDropReceiver,
  sendFile,
  sha256File,
} from "../../../../packages/transfer/src/index.js";
import { getNumberFlag, getStringFlag } from "../config/cli.js";

export interface BenchmarkEntry {
  concurrency: number;
  bytesTransferred: number;
  durationMs: number;
  throughputMBps: number;
  cpuUserMs: number;
  cpuSystemMs: number;
  peakRssBytes: number;
  peakHeapUsedBytes: number;
  failedChunkAttempts: number;
  retryCount: number;
  verified: boolean;
}

export interface BenchmarkReport {
  timestamp: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  cpuCount: number;
  mode: "loopback" | "remote";
  fileSizeBytes: number;
  chunkSizeBytes: number;
  highWaterMarkBytes: number;
  sha256: string;
  results: BenchmarkEntry[];
}

async function generateTestFile(filePath: string, sizeBytes: number): Promise<void> {
  const fh = await fsp.open(filePath, "w");
  try {
    // Write pseudo-random 1 MiB blocks so OS compression/dedup cannot distort measurements.
    const blockSize = 1024 * 1024;
    let remaining = sizeBytes;
    while (remaining > 0) {
      const toWrite = Math.min(blockSize, remaining);
      const buf = crypto.randomBytes(toWrite);
      await fh.write(buf, 0, toWrite);
      remaining -= toWrite;
    }
  } finally {
    await fh.close();
  }
}

export async function runBenchmark(flags: Record<string, string | boolean>): Promise<void> {
  const hostFlag = getStringFlag(flags, "host");
  const portFlag = getNumberFlag(flags, "port", 7777);
  const fileFlag = getStringFlag(flags, "file");
  const sizeMb = getNumberFlag(flags, "size-mb", 64);
  const chunkSizeMb = getNumberFlag(flags, "chunk-size-mb", DEFAULT_CHUNK_SIZE / (1024 * 1024));
  const hwmKb = getNumberFlag(flags, "hwm-kb", DEFAULT_STREAM_HIGH_WATER_MARK / 1024);
  const outPath = getStringFlag(flags, "out");
  const concRaw = getStringFlag(flags, "concurrencies", "1,2,4,8,16")!;
  const concurrencies = concRaw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 16);

  if (concurrencies.length === 0) {
    throw new Error("No valid concurrency levels supplied (expected integers 1..16)");
  }

  const chunkSizeBytes = Math.floor(chunkSizeMb * 1024 * 1024);
  const highWaterMarkBytes = Math.floor(hwmKb * 1024);
  const silentLogger = createLogger("benchmark", "error", true);

  let tempDir: string | null = null;
  let testFilePath: string;
  let receiver: MeshDropReceiver | null = null;
  let targetHost = hostFlag ?? "127.0.0.1";
  let targetPort = portFlag;

  try {
    if (!fileFlag || !hostFlag) {
      tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "meshdrop-bench-"));
    }

    if (fileFlag) {
      testFilePath = path.resolve(fileFlag);
    } else {
      testFilePath = path.join(tempDir!, `bench-${sizeMb}mb.bin`);
      await generateTestFile(testFilePath, Math.floor(sizeMb * 1024 * 1024));
    }

    const stat = await fsp.stat(testFilePath);
    const fileSha256 = await sha256File(testFilePath, highWaterMarkBytes);

    if (!hostFlag) {
      const destDir = path.join(tempDir!, "received");
      receiver = new MeshDropReceiver({
        host: "127.0.0.1",
        port: 0,
        destinationDir: destDir,
        highWaterMark: highWaterMarkBytes,
        logger: silentLogger,
      });
      await receiver.start();
      targetHost = "127.0.0.1";
      targetPort = receiver.getPort();
    }

    const results: BenchmarkEntry[] = [];

    for (const c of concurrencies) {
      const res = await sendFile({
        host: targetHost,
        port: targetPort,
        filePath: testFilePath,
        remoteFileName: `bench-c${c}.bin`,
        mode: "chunked",
        chunkSize: chunkSizeBytes,
        concurrency: c,
        highWaterMark: highWaterMarkBytes,
        precomputedSha256: fileSha256,
        logger: silentLogger,
      });

      results.push({
        concurrency: c,
        bytesTransferred: res.fileSize,
        durationMs: Math.round(res.durationMs * 100) / 100,
        throughputMBps: Math.round(res.throughputMBps * 100) / 100,
        cpuUserMs: Math.round(res.cpuUserMs * 100) / 100,
        cpuSystemMs: Math.round(res.cpuSystemMs * 100) / 100,
        peakRssBytes: res.peakRssBytes,
        peakHeapUsedBytes: res.peakHeapUsedBytes,
        failedChunkAttempts: res.failedChunkAttempts,
        retryCount: res.retryCount,
        verified: res.verified,
      });
    }

    const report: BenchmarkReport = {
      timestamp: new Date().toISOString(),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      cpuCount: os.cpus().length,
      mode: hostFlag ? "remote" : "loopback",
      fileSizeBytes: stat.size,
      chunkSizeBytes,
      highWaterMarkBytes,
      sha256: fileSha256,
      results,
    };

    console.log(
      `\nMeshDrop Benchmark (${report.mode}) — ${(stat.size / (1024 * 1024)).toFixed(1)} MiB, chunk=${(chunkSizeBytes / (1024 * 1024)).toFixed(1)} MiB, hwm=${(highWaterMarkBytes / 1024).toFixed(0)} KiB`,
    );
    console.log(
      "--------------------------------------------------------------------------------------------",
    );
    console.log(
      "Conn | Duration (ms) | Throughput (MB/s) | CPU u/s (ms)   | Peak RSS (MB) | Fails/Retries | OK",
    );
    console.log(
      "--------------------------------------------------------------------------------------------",
    );
    for (const r of results) {
      const cpuStr = `${r.cpuUserMs.toFixed(0)}/${r.cpuSystemMs.toFixed(0)}`;
      console.log(
        `${String(r.concurrency).padStart(4)} | ${r.durationMs.toFixed(1).padStart(13)} | ${r.throughputMBps.toFixed(2).padStart(17)} | ${cpuStr.padStart(14)} | ${(r.peakRssBytes / 1_000_000).toFixed(1).padStart(13)} | ${`${r.failedChunkAttempts}/${r.retryCount}`.padStart(13)} | ${r.verified ? "yes" : "NO"}`,
      );
    }
    console.log(
      "--------------------------------------------------------------------------------------------",
    );

    if (outPath) {
      const resolvedOut = path.resolve(outPath);
      await fsp.mkdir(path.dirname(resolvedOut), { recursive: true });
      await fsp.writeFile(resolvedOut, JSON.stringify(report, null, 2) + "\n", "utf8");
      console.log(`\nSaved JSON report to ${resolvedOut}`);
    }
  } finally {
    if (receiver) {
      await receiver.stop();
    }
    if (tempDir && fs.existsSync(tempDir)) {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  }
}
