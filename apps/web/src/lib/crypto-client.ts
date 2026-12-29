"use client";

/**
 * Browser-side end-to-end encryption using Web Crypto API.
 * Room key is derived via HKDF-SHA256 from the high-entropy invitation secret
 * stored in the URL #fragment (which is never transmitted to Vercel).
 */
export async function deriveRoomKey(inviteSecret: string, roomId: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    "raw",
    enc.encode(inviteSecret),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode(`meshdrop:v2:room:${roomId}`),
      info: enc.encode("file-chunk-aes-256-gcm"),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptChunk(
  key: CryptoKey,
  plaintext: ArrayBuffer,
  transferId: string,
  chunkIndex: number,
): Promise<{ iv: Uint8Array; ciphertext: ArrayBuffer }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new TextEncoder().encode(`${transferId}:${chunkIndex}`);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: aad },
    key,
    plaintext,
  );
  return { iv, ciphertext };
}

export async function decryptChunk(
  key: CryptoKey,
  iv: Uint8Array,
  ciphertext: ArrayBuffer,
  transferId: string,
  chunkIndex: number,
): Promise<ArrayBuffer> {
  const aad = new TextEncoder().encode(`${transferId}:${chunkIndex}`);
  return crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as Uint8Array<ArrayBuffer>, additionalData: aad },
    key,
    ciphertext,
  );
}

export async function sha256HexFromBlob(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateClientSecret(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
