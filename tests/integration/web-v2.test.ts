import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => {
        if (addr && typeof addr === "object") resolve(addr.port);
        else reject(new Error("Could not allocate port"));
      });
    });
  });
}

async function waitForServer(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/`);
      if (res.status < 500) return;
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Next.js server did not start within ${timeoutMs}ms`);
}

function extractCookie(res: Response): string {
  const setCookie = res.headers.get("set-cookie");
  if (!setCookie) throw new Error("Expected set-cookie header");
  return setCookie.split(";")[0]!;
}

describe("MeshDrop v2.0 Next.js control plane & E2EE crypto", () => {
  let proc: ChildProcess | null = null;
  let baseUrl = "";

  before(async () => {
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    const webDir = path.resolve("apps/web");

    proc = spawn("npx", ["next", "start", "-H", "127.0.0.1", "-p", String(port)], {
      cwd: webDir,
      env: {
        ...process.env,
        NODE_ENV: "production",
        MESHDROP_SESSION_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
      },
      stdio: "ignore",
    });

    await waitForServer(baseUrl);
  });

  after(() => {
    if (proc) {
      proc.kill("SIGTERM");
      proc = null;
    }
  });

  it("encrypts and decrypts chunks with HKDF-SHA256 + AES-256-GCM and rejects tampering", async () => {
    const enc = new TextEncoder();
    const baseKey = await crypto.webcrypto.subtle.importKey(
      "raw",
      enc.encode("super-secret-invite-token"),
      "HKDF",
      false,
      ["deriveKey"],
    );
    const roomKey = await crypto.webcrypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: enc.encode("meshdrop:v2:room:room123"),
        info: enc.encode("file-chunk-aes-256-gcm"),
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );

    const plaintext = crypto.randomBytes(64 * 1024);
    const iv = crypto.webcrypto.getRandomValues(new Uint8Array(12));
    const aad = enc.encode("tr_1:0");
    const ciphertext = await crypto.webcrypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      roomKey,
      plaintext,
    );

    // Valid decrypt
    const decrypted = await crypto.webcrypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      roomKey,
      ciphertext,
    );
    assert.deepEqual(Buffer.from(decrypted), plaintext);

    // Wrong chunkIndex AAD must fail
    await assert.rejects(() =>
      crypto.webcrypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: enc.encode("tr_1:1") },
        roomKey,
        ciphertext,
      ),
    );
  });

  it("runs full room, join, passcode, file pool, messaging, transfer, signaling, and leave lifecycle", async () => {
    // 1. Create room
    const createRes = await fetch(`${baseUrl}/api/rooms`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Test Room", passcode: "4829", displayName: "HostPC" }),
    });
    assert.equal(createRes.status, 201);
    const hostCookie = extractCookie(createRes);
    const created = (await createRes.json()) as {
      room: { id: string; name: string };
      participantId: string;
      inviteSecret: string;
    };
    const roomId = created.room.id;
    const hostId = created.participantId;
    const inviteSecret = created.inviteSecret;

    // 2. Unauthorized access fails
    const unauthRes = await fetch(`${baseUrl}/api/rooms/${roomId}`);
    assert.equal(unauthRes.status, 401);

    // 3. Host can read room
    const hostRoomRes = await fetch(`${baseUrl}/api/rooms/${roomId}`, {
      headers: { Cookie: hostCookie },
    });
    assert.equal(hostRoomRes.status, 200);

    // 4. Join with wrong secret fails (403)
    const badJoin = await fetch(`${baseUrl}/api/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteSecret: "wrong-secret-0123456789", displayName: "Bad" }),
    });
    assert.equal(badJoin.status, 403);

    // 5. Join with valid invite secret succeeds
    const joinRes = await fetch(`${baseUrl}/api/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ inviteSecret, displayName: "Phone1" }),
    });
    assert.equal(joinRes.status, 200);
    const phoneCookie = extractCookie(joinRes);
    const joined = (await joinRes.json()) as { participantId: string };
    const phoneId = joined.participantId;

    // 6. Join with wrong passcode fails (403), valid passcode succeeds (200)
    const badPass = await fetch(`${baseUrl}/api/rooms/join-by-passcode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomName: "test room", passcode: "9999", displayName: "Phone2" }),
    });
    assert.equal(badPass.status, 403);

    const goodPass = await fetch(`${baseUrl}/api/rooms/join-by-passcode`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roomName: "test room", passcode: "4829", displayName: "Phone2" }),
    });
    assert.equal(goodPass.status, 200);

    // 7. File pool validation + advertising
    const badFile = await fetch(`${baseUrl}/api/rooms/${roomId}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: hostCookie },
      body: JSON.stringify({ name: "../evil.exe", size: 100, sha256: "a".repeat(64) }),
    });
    assert.equal(badFile.status, 400);

    const fakeSha = crypto.createHash("sha256").update("hello").digest("hex");
    const addFileRes = await fetch(`${baseUrl}/api/rooms/${roomId}/files`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: hostCookie },
      body: JSON.stringify({ name: "photo.jpg", mimeType: "image/jpeg", size: 5, sha256: fakeSha }),
    });
    assert.equal(addFileRes.status, 201);
    const { file } = (await addFileRes.json()) as { file: { id: string } };

    // 8. Transfer request (auto-accepted) + signaling offer/answer/ice
    const trRes = await fetch(`${baseUrl}/api/transfers/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: phoneCookie },
      body: JSON.stringify({ fileId: file.id }),
    });
    assert.equal(trRes.status, 201);
    const { transfer } = (await trRes.json()) as { transfer: { id: string; status: string } };
    assert.equal(transfer.status, "accepted");

    const offerRes = await fetch(`${baseUrl}/api/signaling/offer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: hostCookie },
      body: JSON.stringify({
        transferId: transfer.id,
        toParticipantId: phoneId,
        sdp: { type: "offer", sdp: "v=0" },
      }),
    });
    assert.equal(offerRes.status, 200);

    const answerRes = await fetch(`${baseUrl}/api/signaling/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: phoneCookie },
      body: JSON.stringify({
        transferId: transfer.id,
        toParticipantId: hostId,
        sdp: { type: "answer", sdp: "v=0" },
      }),
    });
    assert.equal(answerRes.status, 200);

    const iceRes = await fetch(`${baseUrl}/api/signaling/ice`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: hostCookie },
      body: JSON.stringify({
        transferId: transfer.id,
        toParticipantId: phoneId,
        candidate: { candidate: "candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host" },
      }),
    });
    assert.equal(iceRes.status, 200);

    // 9. Room messaging
    const emptyMsg = await fetch(`${baseUrl}/api/rooms/${roomId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: hostCookie },
      body: JSON.stringify({ text: "   " }),
    });
    assert.equal(emptyMsg.status, 400);

    const msgRes = await fetch(`${baseUrl}/api/rooms/${roomId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: hostCookie },
      body: JSON.stringify({ text: "Hello from PC!" }),
    });
    assert.equal(msgRes.status, 201);

    // 10. Phone events polling receives offer, ice, and chat message
    const evRes = await fetch(`${baseUrl}/api/rooms/${roomId}/events?after=0`, {
      headers: { Cookie: phoneCookie },
    });
    assert.equal(evRes.status, 200);
    const evData = (await evRes.json()) as {
      events: Array<{ type: string }>;
      messages: Array<{ text: string }>;
    };
    const evTypes = new Set(evData.events.map((e) => e.type));
    assert.ok(evTypes.has("signal.offer"));
    assert.ok(evTypes.has("signal.ice"));
    assert.ok(evTypes.has("message.sent"));
    assert.equal(evData.messages[0]?.text, "Hello from PC!");

    // 11. Non-owner cannot delete host's file (403); host can (200)
    const badDel = await fetch(`${baseUrl}/api/rooms/${roomId}/files/${file.id}`, {
      method: "DELETE",
      headers: { Cookie: phoneCookie },
    });
    assert.equal(badDel.status, 403);

    const goodDel = await fetch(`${baseUrl}/api/rooms/${roomId}/files/${file.id}`, {
      method: "DELETE",
      headers: { Cookie: hostCookie },
    });
    assert.equal(goodDel.status, 200);

    // 12. Leave room removes participant
    const leaveRes = await fetch(`${baseUrl}/api/rooms/${roomId}/leave`, {
      method: "POST",
      headers: { Cookie: phoneCookie },
    });
    assert.equal(leaveRes.status, 200);

    const afterLeave = await fetch(`${baseUrl}/api/rooms/${roomId}`, {
      headers: { Cookie: phoneCookie },
    });
    assert.equal(afterLeave.status, 403);
  });
});
