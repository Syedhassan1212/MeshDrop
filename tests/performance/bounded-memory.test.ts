import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createLogger, MeshDropReceiver, sendFile } from "../../packages/transfer/src/index.js";

const silentLogger = createLogger("test-perf", "error", true);

describe("MeshDrop bounded memory behavior", () => {
  it("streams a 24 MiB file without proportional heap growth", async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "meshdrop-mem-"));
    const srcFile = path.join(tmpDir, "mem-24m.bin");
    const destDir = path.join(tmpDir, "dest");
    await fsp.mkdir(destDir, { recursive: true });

    const fh = await fsp.open(srcFile, "w");
    try {
      for (let i = 0; i < 24; i++) {
        await fh.write(crypto.randomBytes(1024 * 1024));
      }
    } finally {
      await fh.close();
    }

    const receiver = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      highWaterMark: 64 * 1024,
      logger: silentLogger,
    });
    await receiver.start();

    try {
      const heapBefore = process.memoryUsage().heapUsed;
      const res = await sendFile({
        host: "127.0.0.1",
        port: receiver.getPort(),
        filePath: srcFile,
        mode: "chunked",
        chunkSize: 4 * 1024 * 1024,
        concurrency: 2,
        highWaterMark: 64 * 1024,
        logger: silentLogger,
      });

      assert.equal(res.verified, true);
      const heapGrowth = res.peakHeapUsedBytes - heapBefore;
      // Even in-process (sender + receiver sharing one heap), streaming with 64 KiB
      // highWaterMark should keep heap growth strictly smaller than the 24 MiB file.
      assert.ok(
        heapGrowth < 20 * 1024 * 1024,
        `Expected heap growth < 20 MiB for 24 MiB file, got ${(heapGrowth / (1024 * 1024)).toFixed(2)} MiB`,
      );
    } finally {
      await receiver.stop();
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
