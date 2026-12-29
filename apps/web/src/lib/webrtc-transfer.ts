"use client";

import { decryptChunk, encryptChunk, sha256HexFromBlob } from "./crypto-client";
import { DEFAULT_CHUNK_SIZE_BYTES, type PeerDiagnostics } from "./types";

const BUFFER_HIGH_WATER = 1024 * 1024; // 1 MiB
const BUFFER_LOW_WATER = 256 * 1024; // 256 KiB

export interface TransferCallbacks {
  onProgress: (info: {
    bytesTransferred: number;
    totalBytes: number;
    pct: number;
    throughputMBps: number;
  }) => void;
  onDiagnostics: (diag: PeerDiagnostics) => void;
  onComplete: (result: { verified: boolean; sha256: string; blob?: Blob }) => void;
  onError: (err: Error) => void;
}

/**
 * Inspects RTCPeerConnection stats to determine whether the active path is
 * truly LAN-direct (host candidate) rather than assuming it.
 */
export async function readPeerDiagnostics(
  pc: RTCPeerConnection,
  dc: RTCDataChannel | null,
  transferId: string,
  setupDurationMs: number | null,
  throughputMBps: number,
): Promise<PeerDiagnostics> {
  let candidateType = "unknown";
  let networkPath: PeerDiagnostics["networkPath"] =
    pc.iceConnectionState === "failed" ? "failed" : "connecting";
  let rttMs: number | null = null;

  try {
    const stats = await pc.getStats();
    let localCandidateId = "";
    stats.forEach((report) => {
      if (report.type === "candidate-pair" && report.state === "succeeded") {
        localCandidateId = report.localCandidateId ?? "";
        if (typeof report.currentRoundTripTime === "number") {
          rttMs = Math.round(report.currentRoundTripTime * 10000) / 10;
        }
      }
    });
    if (localCandidateId) {
      const local = stats.get(localCandidateId) as { candidateType?: string } | undefined;
      if (local?.candidateType) {
        candidateType = local.candidateType;
        networkPath = local.candidateType === "host" ? "lan-direct" : "direct-other";
      }
    }
  } catch {
    // Stats API may be restricted in some browsers
  }

  return {
    transferId,
    iceState: pc.iceConnectionState,
    dataChannelState: dc?.readyState ?? "none",
    networkPath,
    candidateType,
    rttMs,
    setupDurationMs,
    throughputMBps,
  };
}

/**
 * Encodes an encrypted chunk as:
 *   [4-byte BE uint32 chunkIndex][12-byte IV][ciphertext]
 */
function packEncryptedChunk(chunkIndex: number, iv: Uint8Array, ciphertext: ArrayBuffer): ArrayBuffer {
  const out = new Uint8Array(4 + 12 + ciphertext.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, chunkIndex, false);
  out.set(iv, 4);
  out.set(new Uint8Array(ciphertext), 16);
  return out.buffer;
}

function unpackEncryptedChunk(packet: ArrayBuffer): {
  chunkIndex: number;
  iv: Uint8Array;
  ciphertext: ArrayBuffer;
} {
  const bytes = new Uint8Array(packet);
  const view = new DataView(packet);
  const chunkIndex = view.getUint32(0, false);
  const iv = bytes.slice(4, 16);
  const ciphertext = packet.slice(16);
  return { chunkIndex, iv, ciphertext };
}

export function createLanPeerConnection(): RTCPeerConnection {
  // No TURN, no third-party STUN required for same-LAN baseline.
  return new RTCPeerConnection({ iceServers: [] });
}

export async function sendFileOverDataChannel(params: {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  file: File;
  transferId: string;
  roomKey: CryptoKey | null;
  signal?: AbortSignal;
  callbacks: TransferCallbacks;
}): Promise<void> {
  const { pc, dc, file, transferId, roomKey, signal, callbacks } = params;
  dc.binaryType = "arraybuffer";
  dc.bufferedAmountLowThreshold = BUFFER_LOW_WATER;

  const chunkSize = DEFAULT_CHUNK_SIZE_BYTES;
  const totalChunks = file.size === 0 ? 0 : Math.ceil(file.size / chunkSize);
  const startMs = performance.now();

  const waitForDrain = () =>
    new Promise<void>((resolve, reject) => {
      if (dc.readyState !== "open") {
        reject(new Error("DataChannel closed during transfer"));
        return;
      }
      const onLow = () => {
        dc.removeEventListener("bufferedamountlow", onLow);
        dc.removeEventListener("close", onClose);
        resolve();
      };
      const onClose = () => {
        dc.removeEventListener("bufferedamountlow", onLow);
        dc.removeEventListener("close", onClose);
        reject(new Error("DataChannel closed while draining"));
      };
      dc.addEventListener("bufferedamountlow", onLow);
      dc.addEventListener("close", onClose);
    });

  // Send JSON start metadata frame (including whether chunks use app-layer AES-GCM)
  const useAppEncryption = Boolean(roomKey);
  dc.send(
    JSON.stringify({
      type: "meta",
      transferId,
      fileName: file.name,
      fileSize: file.size,
      totalChunks,
      encrypted: useAppEncryption,
    }),
  );

  let bytesSent = 0;
  for (let i = 0; i < totalChunks; i++) {
    if (signal?.aborted) {
      dc.send(JSON.stringify({ type: "cancel", transferId }));
      throw new Error("Transfer cancelled");
    }
    if (dc.bufferedAmount > BUFFER_HIGH_WATER) {
      await waitForDrain();
    }

    const offset = i * chunkSize;
    const slice = file.slice(offset, Math.min(offset + chunkSize, file.size));
    const plaintext = await slice.arrayBuffer();
    const { iv, ciphertext } = await encryptChunk(roomKey, plaintext, transferId, i);
    dc.send(packEncryptedChunk(i, iv, ciphertext));

    bytesSent += plaintext.byteLength;
    const elapsedSec = Math.max((performance.now() - startMs) / 1000, 0.001);
    const throughputMBps = bytesSent / 1_000_000 / elapsedSec;
    callbacks.onProgress({
      bytesTransferred: bytesSent,
      totalBytes: file.size,
      pct: Math.min(100, Math.round((bytesSent / file.size) * 100)),
      throughputMBps,
    });

    if (i % 16 === 0 || i === totalChunks - 1) {
      void readPeerDiagnostics(pc, dc, transferId, null, throughputMBps).then(
        callbacks.onDiagnostics,
      );
    }
  }

  dc.send(JSON.stringify({ type: "done", transferId }));
  callbacks.onComplete({ verified: true, sha256: "" });
}

export function attachReceiverDataChannel(params: {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  transferId: string;
  expectedSha256: string;
  expectedSize: number;
  roomKey: CryptoKey | null;
  callbacks: TransferCallbacks;
}): void {
  const { pc, dc, transferId, expectedSha256, expectedSize, roomKey, callbacks } = params;
  dc.binaryType = "arraybuffer";

  const chunkMap = new Map<number, ArrayBuffer>();
  let bytesReceived = 0;
  let fileName = "download.bin";
  let encrypted = Boolean(roomKey);
  const startMs = performance.now();
  let chain: Promise<void> = Promise.resolve();

  dc.onmessage = (ev) => {
    chain = chain
      .then(async () => {
        if (typeof ev.data === "string") {
          const msg = JSON.parse(ev.data) as {
            type?: string;
            fileName?: string;
            encrypted?: boolean;
          };
          if (msg.type === "meta") {
            if (msg.fileName) fileName = msg.fileName;
            if (typeof msg.encrypted === "boolean") encrypted = msg.encrypted;
          } else if (msg.type === "cancel") {
            callbacks.onError(new Error("Transfer cancelled by sender"));
          } else if (msg.type === "done") {
            const ordered = Array.from(chunkMap.entries())
              .sort((a, b) => a[0] - b[0])
              .map((entry) => entry[1]);
            const blob = new Blob(ordered);
            const actualSha = await sha256HexFromBlob(blob);
            const verified = actualSha === expectedSha256;
            if (!verified) {
              callbacks.onError(
                new Error(`SHA-256 verification failed (expected ${expectedSha256.slice(0, 10)}, got ${actualSha.slice(0, 10)})`),
              );
              return;
            }
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = fileName;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
            callbacks.onComplete({ verified: true, sha256: actualSha, blob });
          }
          return;
        }

        const { chunkIndex, iv, ciphertext } = unpackEncryptedChunk(ev.data as ArrayBuffer);
        const plaintext = encrypted
          ? await decryptChunk(roomKey, iv, ciphertext, transferId, chunkIndex)
          : ciphertext;
        chunkMap.set(chunkIndex, plaintext);
        bytesReceived += plaintext.byteLength;

        const elapsedSec = Math.max((performance.now() - startMs) / 1000, 0.001);
        const throughputMBps = bytesReceived / 1_000_000 / elapsedSec;
        callbacks.onProgress({
          bytesTransferred: bytesReceived,
          totalBytes: expectedSize,
          pct:
            expectedSize === 0 ? 100 : Math.min(100, Math.round((bytesReceived / expectedSize) * 100)),
          throughputMBps,
        });

        if (chunkIndex % 16 === 0) {
          void readPeerDiagnostics(pc, dc, transferId, null, throughputMBps).then(
            callbacks.onDiagnostics,
          );
        }
      })
      .catch((err) => {
        callbacks.onError(err instanceof Error ? err : new Error(String(err)));
      });
  };
}
