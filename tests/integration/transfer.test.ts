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
  validateControlMessage,
  validateFileName,
} from "../../packages/protocol/src/index.js";
import {
  createLogger,
  MeshDropReceiver,
  sendFile,
  sha256File,
} from "../../packages/transfer/src/index.js";

const silentLogger = createLogger("test", "error", true);

async function makeTempDir(prefix: string): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeRandomFile(filePath: string, sizeBytes: number): Promise<void> {
  const fh = await fsp.open(filePath, "w");
  try {
    const block = 1024 * 1024;
    let remaining = sizeBytes;
    while (remaining > 0) {
      const len = Math.min(block, remaining);
      await fh.write(crypto.randomBytes(len), 0, len);
      remaining -= len;
    }
  } finally {
    await fh.close();
  }
}

describe("MeshDrop integration transfers", () => {
  let tmpDir: string;
  let srcDir: string;
  let destDir: string;
  let receiver: MeshDropReceiver;

  beforeEach(async () => {
    tmpDir = await makeTempDir("meshdrop-int-");
    srcDir = path.join(tmpDir, "src");
    destDir = path.join(tmpDir, "dest");
    await fsp.mkdir(srcDir, { recursive: true });
    await fsp.mkdir(destDir, { recursive: true });

    receiver = new MeshDropReceiver({
      host: "127.0.0.1",
      port: 0,
      destinationDir: destDir,
      logger: silentLogger,
    });
    await receiver.start();
  });

  afterEach(async () => {
    await receiver.stop();
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("transfers a small text file in stream mode (Phase 1)", async () => {
    const srcFile = path.join(srcDir, "hello.txt");
    await fsp.writeFile(srcFile, "Hello MeshDrop LAN!\n", "utf8");

    const res = await sendFile({
      host: "127.0.0.1",
      port: receiver.getPort(),
      filePath: srcFile,
      mode: "stream",
      logger: silentLogger,
    });

    assert.equal(res.verified, true);
    assert.equal(res.mode, "stream");
    const received = await fsp.readFile(path.join(destDir, "hello.txt"), "utf8");
    assert.equal(received, "Hello MeshDrop LAN!\n");
  });

  it("transfers a binary file in chunked mode with SHA-256 verification", async () => {
    const srcFile = path.join(srcDir, "payload.bin");
    const bytes = crypto.randomBytes(3 * 1024 * 1024 + 137);
    await fsp.writeFile(srcFile, bytes);

    const expectedSha = await sha256File(srcFile);
    const res = await sendFile({
      host: "127.0.0.1",
      port: receiver.getPort(),
      filePath: srcFile,
      mode: "chunked",
      chunkSize: 1024 * 1024,
      concurrency: 2,
      logger: silentLogger,
    });

    assert.equal(res.verified, true);
    assert.equal(res.sha256, expectedSha);
    assert.equal(res.totalChunks, 4);

    const destFile = path.join(destDir, "payload.bin");
    const actualSha = await sha256File(destFile);
    assert.equal(actualSha, expectedSha);
  });

  it("transfers an empty (0-byte) file in both stream and chunked modes", async () => {
    const srcFile = path.join(srcDir, "empty.bin");
    await fsp.writeFile(srcFile, Buffer.alloc(0));
    const emptySha = crypto.createHash("sha256").digest("hex");

    const r1 = await sendFile({
      host: "127.0.0.1",
      port: receiver.getPort(),
      filePath: srcFile,
      remoteFileName: "empty-stream.bin",
      mode: "stream",
      logger: silentLogger,
    });
    assert.equal(r1.verified, true);
    assert.equal(r1.sha256, emptySha);
    assert.equal((await fsp.stat(path.join(destDir, "empty-stream.bin"))).size, 0);

    const r2 = await sendFile({
      host: "127.0.0.1",
      port: receiver.getPort(),
      filePath: srcFile,
      remoteFileName: "empty-chunked.bin",
      mode: "chunked",
      logger: silentLogger,
    });
    assert.equal(r2.verified, true);
    assert.equal(r2.sha256, emptySha);
    assert.equal((await fsp.stat(path.join(destDir, "empty-chunked.bin"))).size, 0);
  });

  it("transfers a larger 20 MiB file across 4 concurrent workers", async () => {
    const srcFile = path.join(srcDir, "large-20m.bin");
    await writeRandomFile(srcFile, 20 * 1024 * 1024);
    const expectedSha = await sha256File(srcFile);

    const res = await sendFile({
      host: "127.0.0.1",
      port: receiver.getPort(),
      filePath: srcFile,
      mode: "chunked",
      chunkSize: 2 * 1024 * 1024,
      concurrency: 4,
      logger: silentLogger,
    });

    assert.equal(res.verified, true);
    assert.equal(res.totalChunks, 10);
    assert.equal(await sha256File(path.join(destDir, "large-20m.bin")), expectedSha);
  });

  it("rejects path traversal and unsafe destination filenames", async () => {
    const unsafe = [
      "../escape.txt",
      "../../etc/passwd",
      "sub/dir/file.txt",
      "sub\\file.txt",
      "C:file.txt",
      ".",
      "..",
      "bad\x00name.txt",
      "",
    ];
    for (const name of unsafe) {
      assert.throws(() => validateFileName(name), `Expected reject for '${name}'`);
    }

    const srcFile = path.join(srcDir, "ok.txt");
    await fsp.writeFile(srcFile, "safe");

    await assert.rejects(
      () =>
        sendFile({
          host: "127.0.0.1",
          port: receiver.getPort(),
          filePath: srcFile,
          remoteFileName: "../escape.txt",
          mode: "chunked",
          logger: silentLogger,
        }),
      /INVALID_PATH/,
    );
  });

  it("rejects invalid protocol version and mismatched metadata", async () => {
    assert.throws(() =>
      validateControlMessage({
        v: 999,
        type: "TRANSFER_CANCEL",
        transferId: "valid_id_1234",
        reason: "test",
      }),
    );

    assert.throws(() =>
      validateControlMessage({
        v: PROTOCOL_VERSION,
        type: "TRANSFER_INIT",
        transferId: "valid_id_1234",
        fileName: "a.bin",
        fileSize: 1000,
        fileSha256: "0".repeat(64),
        mode: "chunked",
        chunkSize: 500,
        totalChunks: 99, // wrong
        concurrency: 1,
      }),
    );

    // Send raw invalid frame to live receiver
    const socket = net.createConnection({ host: "127.0.0.1", port: receiver.getPort() });
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    const reader = new FrameReader(socket);

    await sendMessage(socket, {
      v: PROTOCOL_VERSION,
      type: "TRANSFER_CANCEL",
      transferId: "valid_id_1234",
      reason: "unexpected initial message",
    });

    const reply = await reader.readMessage();
    assert.equal(reply.type, "TRANSFER_ERROR");
    if (reply.type === "TRANSFER_ERROR") {
      assert.equal(reply.code, "INVALID_MESSAGE");
    }
    reader.detach();
    socket.destroy();
  });
});
