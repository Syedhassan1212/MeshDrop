import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  FrameReader,
  PROTOCOL_VERSION,
  sendMessage,
} from "../../packages/protocol/src/index.js";
import {
  ChunkQueue,
  createLogger,
  MeshDropReceiver,
  sendFile,
  sha256File,
  sha256Range,
} from "../../packages/transfer/src/index.js";

const silentLogger = createLogger("test-rel", "error", true);

describe("MeshDrop reliability and recovery", () => {
  let tmpDir: string;
  let srcDir: string;
  let destDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "meshdrop-rel-"));
    srcDir = path.join(tmpDir, "src");
    destDir = path.join(tmpDir, "dest");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(destDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("ChunkQueue tracks retries and bounds failures correctly", () => {
    const q = new ChunkQueue(3, [1], 2);
    assert.equal(q.getStats().pendingChunks, 2);

    const t0 = q.next()!;
    assert.equal(t0.chunkIndex, 0);
    assert.equal(t0.attempts, 1);

    assert.equal(q.markFailed(0, t0.attempts, new Error("net")), true);
    assert.equal(q.getStats().retryCount, 1);

    const t2 = q.next()!;
    assert.equal(t2.chunkIndex, 2);
    q.markCompleted(2);

    const retry1 = q.next()!;
    assert.equal(retry1.chunkIndex, 0);
    assert.equal(retry1.attempts, 2);
    assert.equal(q.markFailed(0, retry1.attempts, new Error("net")), true);

    const retry2 = q.next()!;
    assert.equal(retry2.chunkIndex, 0);
    assert.equal(retry2.attempts, 3);
    assert.equal(q.markFailed(0, retry2.attempts, new Error("net")), false);
    assert.ok(q.getFatalError() !== null);
  });

  it("resumes an interrupted transfer after receiver restart without corrupting the file", async () => {
    const srcFile = path.join(srcDir, "resume.bin");
    const size = 6 * 1024 * 1024;
    const chunkSize = 1024 * 1024;
    await fsp.writeFile(srcFile, crypto.randomBytes(size));
    const expectedSha = await sha256File(srcFile);
    const transferId = "resume_test_0001";

    const controller = new AbortController();
    let storedBeforeAbort = 0;

    // First receiver instance
    const receiver1 = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      logger: silentLogger,
      onChunkStored: ({ completedCount }) => {
        storedBeforeAbort = completedCount;
        if (completedCount >= 3) {
          controller.abort();
        }
      },
    });
    await receiver1.start();

    await assert.rejects(
      () =>
        sendFile({
          host: "127.0.0.1",
          port: receiver1.getPort(),
          filePath: srcFile,
          transferId,
          mode: "chunked",
          chunkSize,
          concurrency: 1,
          signal: controller.signal,
          logger: silentLogger,
        }),
      /aborted/i,
    );

    assert.ok(storedBeforeAbort >= 3, `Expected at least 3 stored chunks, got ${storedBeforeAbort}`);
    // Simulate full receiver restart
    await receiver1.stop();

    // Second receiver instance pointing at the same destination directory
    const receiver2 = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      logger: silentLogger,
    });
    await receiver2.start();

    try {
      const resumedRes = await sendFile({
        host: "127.0.0.1",
        port: receiver2.getPort(),
        filePath: srcFile,
        transferId,
        mode: "chunked",
        chunkSize,
        concurrency: 2,
        logger: silentLogger,
      });

      assert.equal(resumedRes.verified, true);
      assert.equal(resumedRes.resumed, true);
      assert.ok(
        resumedRes.skippedChunks >= 3,
        `Expected >=3 skipped chunks on resume, got ${resumedRes.skippedChunks}`,
      );
      assert.equal(await sha256File(path.join(destDir, "resume.bin")), expectedSha);
    } finally {
      await receiver2.stop();
    }
  });

  it("revalidates and re-transfers a corrupted chunk in the temp file on resume", async () => {
    const srcFile = path.join(srcDir, "corrupt-resume.bin");
    const size = 4 * 1024 * 1024;
    const chunkSize = 1024 * 1024;
    await fsp.writeFile(srcFile, crypto.randomBytes(size));
    const expectedSha = await sha256File(srcFile);
    const transferId = "corrupt_resume_01";

    const controller = new AbortController();
    const receiver1 = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      logger: silentLogger,
      onChunkStored: ({ completedCount }) => {
        if (completedCount >= 2) controller.abort();
      },
    });
    await receiver1.start();

    await assert.rejects(() =>
      sendFile({
        host: "127.0.0.1",
        port: receiver1.getPort(),
        filePath: srcFile,
        transferId,
        mode: "chunked",
        chunkSize,
        concurrency: 1,
        signal: controller.signal,
        logger: silentLogger,
      }),
    );
    await receiver1.stop();

    // Flip a byte inside chunk 0 of the persisted .part file
    const partPath = path.join(destDir, ".meshdrop", `${transferId}.part`);
    const fh = await fsp.open(partPath, "r+");
    try {
      const b = Buffer.alloc(1);
      await fh.read(b, 0, 1, 100);
      b[0] = (b[0] ?? 0) ^ 0xff;
      await fh.write(b, 0, 1, 100);
    } finally {
      await fh.close();
    }

    const receiver2 = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      logger: silentLogger,
    });
    await receiver2.start();
    try {
      const res = await sendFile({
        host: "127.0.0.1",
        port: receiver2.getPort(),
        filePath: srcFile,
        transferId,
        mode: "chunked",
        chunkSize,
        concurrency: 2,
        logger: silentLogger,
      });

      assert.equal(res.verified, true);
      assert.equal(res.resumed, true);
      // Chunk 0 was corrupted so at most 1 chunk (chunk 1) should be skipped
      assert.equal(res.skippedChunks, 1);
      assert.equal(await sha256File(path.join(destDir, "corrupt-resume.bin")), expectedSha);
    } finally {
      await receiver2.stop();
    }
  });

  it("retries failed chunks and succeeds cleanly", async () => {
    const srcFile = path.join(srcDir, "retry.bin");
    const size = 3 * 1024 * 1024;
    await fsp.writeFile(srcFile, crypto.randomBytes(size));
    const expectedSha = await sha256File(srcFile);

    let failedOnce = false;
    const receiver = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      logger: silentLogger,
      onBeforeChunkAck: ({ chunkIndex }) => {
        if (chunkIndex === 1 && !failedOnce) {
          failedOnce = true;
          return "fail";
        }
        return "ok";
      },
    });
    await receiver.start();

    try {
      const res = await sendFile({
        host: "127.0.0.1",
        port: receiver.getPort(),
        filePath: srcFile,
        mode: "chunked",
        chunkSize: 1024 * 1024,
        concurrency: 2,
        maxRetries: 2,
        logger: silentLogger,
      });

      assert.equal(res.verified, true);
      assert.equal(res.failedChunkAttempts, 1);
      assert.equal(res.retryCount, 1);
      assert.equal(await sha256File(path.join(destDir, "retry.bin")), expectedSha);
    } finally {
      await receiver.stop();
    }
  });

  it("handles duplicate chunks gracefully without corrupting the destination", async () => {
    const srcFile = path.join(srcDir, "dup.bin");
    const chunkSize = 512 * 1024;
    const fileBuf = crypto.randomBytes(chunkSize * 2);
    await fsp.writeFile(srcFile, fileBuf);
    const fileSha = await sha256File(srcFile);
    const transferId = "duplicate_test_01";

    const receiver = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      logger: silentLogger,
    });
    await receiver.start();

    try {
      const ctrl = net.createConnection({ host: "127.0.0.1", port: receiver.getPort() });
      await new Promise<void>((r) => ctrl.once("connect", r));
      const ctrlReader = new FrameReader(ctrl);

      await sendMessage(ctrl, {
        v: PROTOCOL_VERSION,
        type: "TRANSFER_INIT",
        transferId,
        fileName: "dup.bin",
        fileSize: fileBuf.byteLength,
        fileSha256: fileSha,
        mode: "chunked",
        chunkSize,
        totalChunks: 2,
        concurrency: 1,
      });
      const accept = await ctrlReader.readMessage();
      assert.equal(accept.type, "TRANSFER_ACCEPT");

      const dataSock = net.createConnection({ host: "127.0.0.1", port: receiver.getPort() });
      await new Promise<void>((r) => dataSock.once("connect", r));
      const dataReader = new FrameReader(dataSock);

      const sendChunk = async (idx: number) => {
        const offset = idx * chunkSize;
        const hash = await sha256Range(srcFile, offset, chunkSize);
        await sendMessage(dataSock, {
          v: PROTOCOL_VERSION,
          type: "CHUNK_META",
          transferId,
          chunkIndex: idx,
          offset,
          length: chunkSize,
          sha256: hash,
        });
        dataSock.write(fileBuf.subarray(offset, offset + chunkSize));
        return dataReader.readMessage();
      };

      const ack0a = await sendChunk(0);
      assert.equal(ack0a.type, "CHUNK_ACK");
      if (ack0a.type === "CHUNK_ACK") assert.equal(ack0a.status, "ok");

      // Send chunk 0 a second time
      const ack0b = await sendChunk(0);
      assert.equal(ack0b.type, "CHUNK_ACK");
      if (ack0b.type === "CHUNK_ACK") assert.equal(ack0b.status, "duplicate");

      const ack1 = await sendChunk(1);
      assert.equal(ack1.type, "CHUNK_ACK");
      if (ack1.type === "CHUNK_ACK") assert.equal(ack1.status, "ok");

      await sendMessage(ctrl, {
        v: PROTOCOL_VERSION,
        type: "TRANSFER_COMPLETE",
        transferId,
        fileSha256: fileSha,
      });
      const verified = await ctrlReader.readMessage();
      assert.equal(verified.type, "TRANSFER_VERIFIED");
      if (verified.type === "TRANSFER_VERIFIED") {
        assert.equal(verified.ok, true);
      }

      dataReader.detach();
      dataSock.destroy();
      ctrlReader.detach();
      ctrl.destroy();

      assert.equal(await sha256File(path.join(destDir, "dup.bin")), fileSha);
    } finally {
      await receiver.stop();
    }
  });
});
