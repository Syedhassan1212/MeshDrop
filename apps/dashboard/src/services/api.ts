import type { ConnectedPeer, DeviceInfo, TransferRecord, UploadRecord } from "../types";

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as { message?: string } & T;
  if (!res.ok) {
    throw new Error(data.message ?? `Request failed (HTTP ${res.status})`);
  }
  return data;
}

export function fetchHealth(): Promise<{ status: string } & DeviceInfo> {
  return requestJson("/api/health");
}

export function fetchDevices(): Promise<{ local: DeviceInfo; devices: ConnectedPeer[] }> {
  return requestJson("/api/devices");
}

export function connectDevice(host: string, port: number): Promise<{ device: ConnectedPeer }> {
  return requestJson("/api/devices/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host, port }),
  });
}

export function pairDevice(deviceId: string): Promise<{ device: ConnectedPeer }> {
  return requestJson("/api/pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ deviceId }),
  });
}

export function fetchTransfers(): Promise<{ transfers: TransferRecord[] }> {
  return requestJson("/api/transfers");
}

export function startTransfer(params: {
  uploadId: string;
  peerId: string;
  concurrency?: number;
}): Promise<{ transfer: TransferRecord }> {
  return requestJson("/api/transfers", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
  });
}

export function acceptTransfer(id: string): Promise<{ transfer: TransferRecord }> {
  return requestJson(`/api/transfers/${encodeURIComponent(id)}/accept`, { method: "POST" });
}

export function rejectTransfer(id: string, reason?: string): Promise<{ transfer: TransferRecord }> {
  return requestJson(`/api/transfers/${encodeURIComponent(id)}/reject`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason: reason ?? "Rejected by user" }),
  });
}

export function pauseTransfer(id: string): Promise<{ transfer: TransferRecord }> {
  return requestJson(`/api/transfers/${encodeURIComponent(id)}/pause`, { method: "POST" });
}

export function resumeTransfer(id: string): Promise<{ transfer: TransferRecord }> {
  return requestJson(`/api/transfers/${encodeURIComponent(id)}/resume`, { method: "POST" });
}

export function cancelTransfer(id: string): Promise<{ transfer: TransferRecord }> {
  return requestJson(`/api/transfers/${encodeURIComponent(id)}/cancel`, { method: "POST" });
}

export type FileCategory =
  | "images"
  | "videos"
  | "audio"
  | "documents"
  | "archives"
  | "other";

export interface DirectFileEntry {
  name: string;
  size: number;
  modifiedAt: string;
  category: FileCategory;
  mimeType: string;
  sha256?: string;
}

export function fetchDirectFiles(): Promise<{ files: DirectFileEntry[] }> {
  return requestJson("/api/direct/files");
}

export function deleteDirectFile(name: string): Promise<{ deleted: string }> {
  return requestJson(`/api/direct/files/${encodeURIComponent(name)}`, { method: "DELETE" });
}

export function getDirectDownloadUrl(name: string): string {
  return `/api/direct/files/${encodeURIComponent(name)}`;
}

export function getDirectInlineUrl(name: string): string {
  return `/api/direct/files/${encodeURIComponent(name)}?inline=1`;
}

/**
 * Streams a File directly into the agent's destination folder (Phone -> PC)
 * with zero installs required on the phone.
 */
export function uploadDirectFile(
  file: File,
  onProgress: (info: UploadProgressInfo) => void,
): Promise<DirectFileEntry> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const startMs = performance.now();
    xhr.open("POST", "/api/direct/upload", true);
    xhr.setRequestHeader("x-meshdrop-filename", encodeURIComponent(file.name));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const elapsedSec = Math.max((performance.now() - startMs) / 1000, 0.001);
        const speedMBps = ev.loaded / 1_000_000 / elapsedSec;
        const remainingBytes = Math.max(ev.total - ev.loaded, 0);
        const bytesPerSec = ev.loaded / elapsedSec;
        onProgress({
          pct: Math.min(100, Math.round((ev.loaded / ev.total) * 100)),
          loadedBytes: ev.loaded,
          totalBytes: ev.total,
          speedMBps,
          etaSeconds: bytesPerSec > 0 ? remainingBytes / bytesPerSec : null,
        });
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText) as { file?: DirectFileEntry; message?: string };
        if (xhr.status >= 200 && xhr.status < 300 && parsed.file) {
          const elapsedSec = Math.max((performance.now() - startMs) / 1000, 0.001);
          onProgress({
            pct: 100,
            loadedBytes: file.size,
            totalBytes: file.size,
            speedMBps: file.size / 1_000_000 / elapsedSec,
            etaSeconds: 0,
          });
          resolve(parsed.file);
        } else {
          reject(new Error(parsed.message ?? `Upload failed (HTTP ${xhr.status})`));
        }
      } catch {
        reject(new Error(`Upload failed (HTTP ${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error("Network error while uploading file over Wi-Fi"));
    xhr.onabort = () => reject(new Error("Upload cancelled"));
    xhr.send(file);
  });
}

export interface SpeedTestResult {
  sizeMb: number;
  pingMs: number;
  downloadMBps: number;
  downloadMbps: number;
  uploadMBps: number;
  uploadMbps: number;
}

export async function runWifiSpeedTest(
  sizeMb: number,
  onStatus: (label: string, pct: number, liveMBps?: number) => void,
): Promise<SpeedTestResult> {
  // 1. Ping latency (warm up connection, then take second request)
  onStatus("Measuring latency...", 5);
  await fetch("/api/health", { cache: "no-store" });
  const pingStart = performance.now();
  const pingRes = await fetch("/api/health", { cache: "no-store" });
  if (!pingRes.ok) throw new Error("Could not reach PC agent");
  await pingRes.text();
  const pingMs = Math.round((performance.now() - pingStart) * 10) / 10;

  const STREAMS = 4;
  const totalBytes = sizeMb * 1024 * 1024;
  const perStreamMb = Math.max(1, Math.ceil(sizeMb / STREAMS));
  const actualDlTarget = perStreamMb * STREAMS * 1024 * 1024;

  // 2. Parallel download test (PC -> Phone/Browser)
  onStatus(`Testing download speed (${STREAMS} streams)...`, 10);
  const dlStart = performance.now();
  let dlBytes = 0;
  let lastDlEmit = 0;

  await Promise.all(
    Array.from({ length: STREAMS }, async () => {
      const dlRes = await fetch(`/api/speedtest/download?mb=${perStreamMb}`, { cache: "no-store" });
      if (!dlRes.ok || !dlRes.body) throw new Error(`Download test failed (HTTP ${dlRes.status})`);
      const reader = dlRes.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        dlBytes += value.byteLength;
        const now = performance.now();
        if (now - lastDlEmit > 120) {
          lastDlEmit = now;
          const elapsedSec = Math.max((now - dlStart) / 1000, 0.001);
          const pct = 10 + Math.round((dlBytes / actualDlTarget) * 40);
          onStatus(
            `Testing download speed (${STREAMS} streams)...`,
            Math.min(50, pct),
            dlBytes / 1_000_000 / elapsedSec,
          );
        }
      }
    }),
  );

  const dlSec = Math.max((performance.now() - dlStart) / 1000, 0.001);
  const downloadMBps = dlBytes / 1_000_000 / dlSec;
  const downloadMbps = (dlBytes * 8) / 1_000_000 / dlSec;

  // 3. Parallel upload test (Phone/Browser -> PC) using a reusable 1 MiB buffer
  // so low-memory phones do not stall allocating a huge array.
  onStatus(`Testing upload speed (${STREAMS} streams)...`, 55);
  const chunkSize = 1024 * 1024; // 1 MiB
  const seed = new Uint8Array(65536);
  crypto.getRandomValues(seed);
  const reusableChunk = new Uint8Array(chunkSize);
  for (let offset = 0; offset < chunkSize; offset += seed.byteLength) {
    reusableChunk.set(seed, offset);
  }

  const upStart = performance.now();
  let upBytes = 0;
  let lastUpEmit = 0;
  const uploadsPerStream = Math.max(1, Math.ceil(totalBytes / (STREAMS * chunkSize)));
  const actualUpTarget = uploadsPerStream * STREAMS * chunkSize;

  await Promise.all(
    Array.from({ length: STREAMS }, async () => {
      for (let i = 0; i < uploadsPerStream; i++) {
        const upRes = await fetch("/api/speedtest/upload", {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: reusableChunk,
        });
        if (!upRes.ok) throw new Error(`Upload test failed (HTTP ${upRes.status})`);
        upBytes += chunkSize;
        const now = performance.now();
        if (now - lastUpEmit > 120) {
          lastUpEmit = now;
          const elapsedSec = Math.max((now - upStart) / 1000, 0.001);
          const pct = 55 + Math.round((upBytes / actualUpTarget) * 45);
          onStatus(
            `Testing upload speed (${STREAMS} streams)...`,
            Math.min(100, pct),
            upBytes / 1_000_000 / elapsedSec,
          );
        }
      }
    }),
  );

  const upSec = Math.max((performance.now() - upStart) / 1000, 0.001);
  const uploadMBps = upBytes / 1_000_000 / upSec;
  const uploadMbps = (upBytes * 8) / 1_000_000 / upSec;

  onStatus("Done", 100);
  return {
    sizeMb,
    pingMs,
    downloadMBps: Math.round(downloadMBps * 100) / 100,
    downloadMbps: Math.round(downloadMbps * 100) / 100,
    uploadMBps: Math.round(uploadMBps * 100) / 100,
    uploadMbps: Math.round(uploadMbps * 100) / 100,
  };
}

export interface UploadProgressInfo {
  pct: number;
  loadedBytes: number;
  totalBytes: number;
  speedMBps: number;
  etaSeconds: number | null;
}

export function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 1) return "<1s left";
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  const m = Math.floor(seconds / 60);
  const s = Math.ceil(seconds % 60);
  return `${m}m ${s}s left`;
}

/**
 * Streams a File directly to the local MeshDrop agent over HTTP without loading it into JS memory.
 * Uses XMLHttpRequest so the UI gets real upload progress and speed metrics.
 */
export function uploadFileStreaming(
  file: File,
  onProgress: (info: UploadProgressInfo) => void,
): Promise<UploadRecord> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const startMs = performance.now();
    xhr.open("POST", "/api/uploads", true);
    xhr.setRequestHeader("x-meshdrop-filename", encodeURIComponent(file.name));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        const elapsedSec = Math.max((performance.now() - startMs) / 1000, 0.001);
        const speedMBps = ev.loaded / 1_000_000 / elapsedSec;
        const remainingBytes = Math.max(ev.total - ev.loaded, 0);
        const bytesPerSec = ev.loaded / elapsedSec;
        onProgress({
          pct: Math.min(100, Math.round((ev.loaded / ev.total) * 100)),
          loadedBytes: ev.loaded,
          totalBytes: ev.total,
          speedMBps,
          etaSeconds: bytesPerSec > 0 ? remainingBytes / bytesPerSec : null,
        });
      }
    };

    xhr.onload = () => {
      try {
        const parsed = JSON.parse(xhr.responseText) as { upload?: UploadRecord; message?: string };
        if (xhr.status >= 200 && xhr.status < 300 && parsed.upload) {
          const elapsedSec = Math.max((performance.now() - startMs) / 1000, 0.001);
          onProgress({
            pct: 100,
            loadedBytes: file.size,
            totalBytes: file.size,
            speedMBps: file.size / 1_000_000 / elapsedSec,
            etaSeconds: 0,
          });
          resolve(parsed.upload);
        } else {
          reject(new Error(parsed.message ?? `Upload failed (HTTP ${xhr.status})`));
        }
      } catch {
        reject(new Error(`Upload failed (HTTP ${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error("Network error while uploading file to local agent"));
    xhr.onabort = () => reject(new Error("Upload cancelled"));
    xhr.send(file);
  });
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, idx);
  return `${val >= 100 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}
