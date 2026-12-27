import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import WebSocket from "ws";
import { AgentState } from "../../apps/agent/src/server/agent-state.js";
import { HttpAgentServer } from "../../apps/agent/src/server/http-server.js";
import { createLogger, sha256File } from "../../packages/transfer/src/index.js";

const silentLogger = createLogger("test-web", "error", true);

interface TestAgent {
  state: AgentState;
  http: HttpAgentServer;
  destDir: string;
  baseUrl: string;
  wsUrl: string;
}

async function startTestAgent(name: string, maxUploadBytes = 16 * 1024 * 1024): Promise<TestAgent> {
  const destDir = await fsp.mkdtemp(path.join(os.tmpdir(), `meshdrop-web-${name}-`));
  const state = new AgentState({
    name,
    host: "127.0.0.1",
    httpPort: 0,
    tcpPort: 0,
    destinationDir: destDir,
    maxUploadBytes,
    logger: silentLogger,
  });
  await state.start();

  const dashboardDist = path.resolve("apps/dashboard/dist");
  const http = new HttpAgentServer({ state, dashboardDistDir: dashboardDist });
  await http.start();

  const port = http.getPort();
  return {
    state,
    http,
    destDir,
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
  };
}

async function stopTestAgent(agent: TestAgent): Promise<void> {
  await agent.http.stop();
  await agent.state.stop();
  await fsp.rm(agent.destDir, { recursive: true, force: true });
}

describe("MeshDrop v1.1 web agent & two-agent integration", () => {
  let agentA: TestAgent;
  let agentB: TestAgent;

  beforeEach(async () => {
    agentA = await startTestAgent("Fedora-A", 8 * 1024 * 1024);
    agentB = await startTestAgent("Android-B", 8 * 1024 * 1024);
  });

  afterEach(async () => {
    await stopTestAgent(agentA);
    await stopTestAgent(agentB);
  });

  it("exposes /api/health and serves dashboard static response", async () => {
    const res = await fetch(`${agentA.baseUrl}/api/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { status: string; name: string; protocolVersion: number; tcpPort: number };
    assert.equal(body.status, "ok");
    assert.equal(body.name, "Fedora-A");
    assert.equal(body.protocolVersion, 1);
    assert.ok(body.tcpPort > 0);

    const htmlRes = await fetch(`${agentA.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.length > 0);
  });

  it("rejects path traversal filenames and oversized uploads with cleanup", async () => {
    // Path traversal filename
    const badRes = await fetch(`${agentA.baseUrl}/api/uploads`, {
      method: "POST",
      headers: {
        "x-meshdrop-filename": encodeURIComponent("../evil.bin"),
      },
      body: Buffer.from("nope"),
    });
    assert.equal(badRes.status, 400);

    // Oversized upload (> 8 MiB limit on agentA)
    const bigBuf = crypto.randomBytes(9 * 1024 * 1024);
    const bigRes = await fetch(`${agentA.baseUrl}/api/uploads`, {
      method: "POST",
      headers: {
        "x-meshdrop-filename": encodeURIComponent("too-big.bin"),
      },
      body: bigBuf,
    });
    assert.equal(bigRes.status, 413);

    // Confirm no stray staging files remain
    const stagingFiles = await fsp.readdir(agentA.state.stagingDir);
    assert.equal(stagingFiles.length, 0);
  });

  it("connects peers manually, pairs, handles rejection, and completes verified TCP transfer with WS events", async () => {
    const eventsA: string[] = [];
    const eventsB: string[] = [];

    const wsA = new WebSocket(agentA.wsUrl);
    const wsB = new WebSocket(agentB.wsUrl);
    await Promise.all([
      new Promise<void>((r) => wsA.once("open", () => r())),
      new Promise<void>((r) => wsB.once("open", () => r())),
    ]);

    const completedPromise = new Promise<{ verified: boolean; id: string }>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Timed out waiting for transfer.completed")), 10_000);
      wsA.on("message", (raw) => {
        const ev = JSON.parse(raw.toString("utf8")) as { type: string; payload: { verified?: boolean; id?: string } };
        eventsA.push(ev.type);
        if (ev.type === "transfer.completed") {
          clearTimeout(timeout);
          resolve({ verified: Boolean(ev.payload.verified), id: String(ev.payload.id) });
        }
      });
    });

    wsB.on("message", (raw) => {
      const ev = JSON.parse(raw.toString("utf8")) as { type: string };
      eventsB.push(ev.type);
    });

    try {
      // 1. Agent A manually connects to Agent B
      const connRes = await fetch(`${agentA.baseUrl}/api/devices/connect`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ host: "127.0.0.1", port: agentB.http.getPort() }),
      });
      assert.equal(connRes.status, 200);
      const { device } = (await connRes.json()) as { device: { id: string; name: string; status: string } };
      assert.equal(device.name, "Android-B");
      assert.equal(device.status, "connected");

      // 2. Pair explicitly
      const pairRes = await fetch(`${agentA.baseUrl}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId: device.id }),
      });
      assert.equal(pairRes.status, 200);
      const pairedBody = (await pairRes.json()) as { device: { paired: boolean } };
      assert.equal(pairedBody.device.paired, true);

      // 3. Stream upload a 3 MiB random binary file to Agent A
      const payload = crypto.randomBytes(3 * 1024 * 1024 + 513);
      const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");

      const uploadRes = await fetch(`${agentA.baseUrl}/api/uploads`, {
        method: "POST",
        headers: {
          "x-meshdrop-filename": encodeURIComponent("video-sample.bin"),
          "Content-Type": "application/octet-stream",
        },
        body: payload,
      });
      assert.equal(uploadRes.status, 201);
      const { upload } = (await uploadRes.json()) as { upload: { uploadId: string; sha256: string } };
      assert.equal(upload.sha256, expectedSha);

      // 4. First test explicit rejection
      const rejInitRes = await fetch(`${agentA.baseUrl}/api/transfers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uploadId: upload.uploadId, peerId: device.id, concurrency: 2 }),
      });
      assert.equal(rejInitRes.status, 201);
      const { transfer: rejTr } = (await rejInitRes.json()) as { transfer: { id: string } };

      const rejectRes = await fetch(`${agentB.baseUrl}/api/transfers/${rejTr.id}/reject`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: "Not now" }),
      });
      assert.equal(rejectRes.status, 200);
      const rejDone = (await rejectRes.json()) as { transfer: { status: string } };
      assert.equal(rejDone.transfer.status, "rejected");

      // 5. Now initiate and accept on Agent B -> triggers real TCP chunked transfer
      const initRes = await fetch(`${agentA.baseUrl}/api/transfers`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uploadId: upload.uploadId,
          peerId: device.id,
          chunkSize: 1024 * 1024,
          concurrency: 2,
        }),
      });
      assert.equal(initRes.status, 201);
      const { transfer } = (await initRes.json()) as { transfer: { id: string; status: string } };
      assert.equal(transfer.status, "pending_approval");

      const acceptRes = await fetch(`${agentB.baseUrl}/api/transfers/${transfer.id}/accept`, {
        method: "POST",
      });
      assert.equal(acceptRes.status, 200);

      // 6. Wait for WS completion event and verify SHA-256 on Agent B disk
      const completed = await completedPromise;
      assert.equal(completed.id, transfer.id);
      assert.equal(completed.verified, true);

      const receivedPath = path.join(agentB.destDir, "video-sample.bin");
      const actualSha = await sha256File(receivedPath);
      assert.equal(actualSha, expectedSha);

      assert.ok(eventsA.includes("device.connected"));
      assert.ok(eventsA.includes("transfer.created"));
      assert.ok(eventsA.includes("transfer.rejected"));
      assert.ok(eventsA.includes("transfer.accepted"));
      assert.ok(eventsA.includes("transfer.completed"));
      assert.ok(eventsB.includes("transfer.created"));
      assert.ok(eventsB.includes("transfer.accepted"));
    } finally {
      wsA.close();
      wsB.close();
    }
  });

  it("supports zero-install Phone/Direct upload, listing, streaming download, dedup naming, and delete", async () => {
    const payload = crypto.randomBytes(512 * 1024 + 91);
    const expectedSha = crypto.createHash("sha256").update(payload).digest("hex");

    // Direct upload from phone/browser
    const up1 = await fetch(`${agentA.baseUrl}/api/direct/upload`, {
      method: "POST",
      headers: {
        "x-meshdrop-filename": encodeURIComponent("photo.jpg"),
        "Content-Type": "application/octet-stream",
      },
      body: payload,
    });
    assert.equal(up1.status, 201);
    const body1 = (await up1.json()) as { file: { name: string; size: number; sha256: string } };
    assert.equal(body1.file.name, "photo.jpg");
    assert.equal(body1.file.size, payload.byteLength);
    assert.equal(body1.file.sha256, expectedSha);

    // Duplicate filename should get a safe suffix instead of overwriting
    const up2 = await fetch(`${agentA.baseUrl}/api/direct/upload`, {
      method: "POST",
      headers: {
        "x-meshdrop-filename": encodeURIComponent("photo.jpg"),
        "Content-Type": "application/octet-stream",
      },
      body: payload,
    });
    assert.equal(up2.status, 201);
    const body2 = (await up2.json()) as { file: { name: string } };
    assert.equal(body2.file.name, "photo-1.jpg");

    // List files (hidden .meshdrop* directories excluded)
    const listRes = await fetch(`${agentA.baseUrl}/api/direct/files`);
    assert.equal(listRes.status, 200);
    const { files } = (await listRes.json()) as { files: Array<{ name: string; size: number }> };
    const names = files.map((f) => f.name).sort();
    assert.deepEqual(names, ["photo-1.jpg", "photo.jpg"]);

    // Download back and verify byte-for-byte SHA-256
    const dlRes = await fetch(`${agentA.baseUrl}/api/direct/files/${encodeURIComponent("photo.jpg")}`);
    assert.equal(dlRes.status, 200);
    assert.match(dlRes.headers.get("content-disposition") ?? "", /attachment;/);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(crypto.createHash("sha256").update(dlBuf).digest("hex"), expectedSha);

    // Reject traversal on direct upload/download/delete
    const badUp = await fetch(`${agentA.baseUrl}/api/direct/upload`, {
      method: "POST",
      headers: { "x-meshdrop-filename": encodeURIComponent("../escape.txt") },
      body: Buffer.from("bad"),
    });
    assert.equal(badUp.status, 400);

    const badDl = await fetch(`${agentA.baseUrl}/api/direct/files/${encodeURIComponent("../escape.txt")}`);
    assert.equal(badDl.status, 400);

    // Delete works cleanly
    const delRes = await fetch(`${agentA.baseUrl}/api/direct/files/${encodeURIComponent("photo-1.jpg")}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);

    const afterList = (await (await fetch(`${agentA.baseUrl}/api/direct/files`)).json()) as {
      files: Array<{ name: string }>;
    };
    assert.deepEqual(afterList.files.map((f) => f.name), ["photo.jpg"]);
  });

  it("measures download and upload speed through /api/speedtest endpoints", async () => {
    const dlRes = await fetch(`${agentA.baseUrl}/api/speedtest/download?mb=2`);
    assert.equal(dlRes.status, 200);
    assert.equal(Number(dlRes.headers.get("content-length")), 2 * 1024 * 1024);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.equal(dlBuf.byteLength, 2 * 1024 * 1024);

    const upBuf = crypto.randomBytes(2 * 1024 * 1024);
    const upRes = await fetch(`${agentA.baseUrl}/api/speedtest/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: upBuf,
    });
    assert.equal(upRes.status, 200);
    const metrics = (await upRes.json()) as {
      bytes: number;
      durationMs: number;
      throughputMBps: number;
      throughputMbps: number;
    };
    assert.equal(metrics.bytes, 2 * 1024 * 1024);
    assert.ok(metrics.durationMs > 0);
    assert.ok(metrics.throughputMBps > 0);
    assert.ok(metrics.throughputMbps > 0);
  });

  it("persists direct files, categories, and SHA-256 across server restart and supports inline Range previews", async () => {
    const sharedDest = await fsp.mkdtemp(path.join(os.tmpdir(), "meshdrop-persist-"));
    const startWithDest = async () => {
      const state = new AgentState({
        name: "Persist-PC",
        host: "127.0.0.1",
        httpPort: 0,
        tcpPort: 0,
        destinationDir: sharedDest,
        logger: silentLogger,
      });
      await state.start();
      const http = new HttpAgentServer({ state, dashboardDistDir: path.resolve("apps/dashboard/dist") });
      await http.start();
      return { state, http, baseUrl: `http://127.0.0.1:${http.getPort()}` };
    };

    const imgBytes = crypto.randomBytes(1024);
    const imgSha = crypto.createHash("sha256").update(imgBytes).digest("hex");
    const vidBytes = crypto.randomBytes(4096);
    const vidSha = crypto.createHash("sha256").update(vidBytes).digest("hex");

    // Server instance #1
    const inst1 = await startWithDest();
    try {
      const r1 = await fetch(`${inst1.baseUrl}/api/direct/upload`, {
        method: "POST",
        headers: { "x-meshdrop-filename": encodeURIComponent("vacation.jpg") },
        body: imgBytes,
      });
      assert.equal(r1.status, 201);
      const r2 = await fetch(`${inst1.baseUrl}/api/direct/upload`, {
        method: "POST",
        headers: { "x-meshdrop-filename": encodeURIComponent("clip.mp4") },
        body: vidBytes,
      });
      assert.equal(r2.status, 201);
    } finally {
      await inst1.http.stop();
      await inst1.state.stop();
    }

    // Server instance #2 pointing at the same folder (simulates full server restart)
    const inst2 = await startWithDest();
    try {
      const listRes = await fetch(`${inst2.baseUrl}/api/direct/files`);
      assert.equal(listRes.status, 200);
      const { files } = (await listRes.json()) as {
        files: Array<{ name: string; category: string; mimeType: string; sha256?: string }>;
      };
      const img = files.find((f) => f.name === "vacation.jpg");
      const vid = files.find((f) => f.name === "clip.mp4");
      assert.ok(img);
      assert.ok(vid);
      assert.equal(img.category, "images");
      assert.equal(img.mimeType, "image/jpeg");
      assert.equal(img.sha256, imgSha);
      assert.equal(vid.category, "videos");
      assert.equal(vid.mimeType, "video/mp4");
      assert.equal(vid.sha256, vidSha);

      // Verify inline preview MIME type
      const imgPreview = await fetch(`${inst2.baseUrl}/api/direct/files/vacation.jpg?inline=1`);
      assert.equal(imgPreview.status, 200);
      assert.equal(imgPreview.headers.get("content-type"), "image/jpeg");
      assert.match(imgPreview.headers.get("content-disposition") ?? "", /^inline;/);

      // Verify HTTP Range (206) for video preview/seeking
      const vidRange = await fetch(`${inst2.baseUrl}/api/direct/files/clip.mp4?inline=1`, {
        headers: { Range: "bytes=0-99" },
      });
      assert.equal(vidRange.status, 206);
      assert.equal(vidRange.headers.get("content-range"), "bytes 0-99/4096");
      assert.equal((await vidRange.arrayBuffer()).byteLength, 100);
    } finally {
      await inst2.http.stop();
      await inst2.state.stop();
      await fsp.rm(sharedDest, { recursive: true, force: true });
    }
  });
});
