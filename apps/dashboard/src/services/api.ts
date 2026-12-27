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
  // 1. Ping latency
  onStatus("Measuring latency...", 5);
  const pingStart = performance.now();
  const pingRes = await fetch("/api/health", { cache: "no-store" });
  if (!pingRes.ok) throw new Error("Could not reach PC agent");
  await pingRes.text();
  const pingMs = Math.round((performance.now() - pingStart) * 10) / 10;

  // 2. Download test (PC -> Phone/Browser)
  onStatus("Testing download speed...", 10);
  const dlStart = performance.now();
  const dlRes = await fetch(`/api/speedtest/download?mb=${sizeMb}`, { cache: "no-store" });
  if (!dlRes.ok || !dlRes.body) throw new Error(`Download test failed (HTTP ${dlRes.status})`);
  const totalBytes = sizeMb * 1024 * 1024;
  const reader = dlRes.body.getReader();
  let dlBytes = 0;
  let lastEmit = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    dlBytes += value.byteLength;
    const now = performance.now();
    if (now - lastEmit > 120) {
      lastEmit = now;
      const elapsedSec = Math.max((now - dlStart) / 1000, 0.001);
      const pct = 10 + Math.round((dlBytes / totalBytes) * 40);
      onStatus("Testing download speed...", Math.min(50, pct), dlBytes / 1_000_000 / elapsedSec);
    }
  }
  const dlSec = Math.max((performance.now() - dlStart) / 1000, 0.001);
  const downloadMBps = dlBytes / 1_000_000 / dlSec;
  const downloadMbps = (dlBytes * 8) / 1_000_000 / dlSec;

  // 3. Upload test (Phone/Browser -> PC)
  onStatus("Testing upload speed...", 55);
  const payload = new Uint8Array(totalBytes);
  // Fill with non-zero repeating pattern (crypto.getRandomValues caps at 64 KiB per call)
  const seed = new Uint8Array(65536);
  crypto.getRandomValues(seed);
  for (let offset = 0; offset < payload.byteLength; offset += seed.byteLength) {
    const len = Math.min(seed.byteLength, payload.byteLength - offset);
    payload.set(len === seed.byteLength ? seed : seed.subarray(0, len), offset);
  }

  const uploadMetrics = await new Promise<{ throughputMBps: number; throughputMbps: number }>(
    (resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const upStart = performance.now();
      xhr.open("POST", "/api/speedtest/upload", true);
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0) {
          const elapsedSec = Math.max((performance.now() - upStart) / 1000, 0.001);
          const pct = 55 + Math.round((ev.loaded / ev.total) * 45);
          onStatus("Testing upload speed...", Math.min(100, pct), ev.loaded / 1_000_000 / elapsedSec);
        }
      };
      xhr.onload = () => {
        try {
          const data = JSON.parse(xhr.responseText) as {
            throughputMBps?: number;
            throughputMbps?: number;
            message?: string;
          };
          if (xhr.status >= 200 && xhr.status < 300 && typeof data.throughputMBps === "number") {
            resolve({
              throughputMBps: data.throughputMBps,
              throughputMbps: data.throughputMbps ?? data.throughputMBps * 8,
            });
          } else {
            reject(new Error(data.message ?? `Upload test failed (HTTP ${xhr.status})`));
          }
        } catch {
          reject(new Error(`Upload test failed (HTTP ${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error("Network error during upload speed test"));
      xhr.send(payload);
    },
  );

  onStatus("Done", 100);
  return {
    sizeMb,
    pingMs,
    downloadMBps: Math.round(downloadMBps * 100) / 100,
    downloadMbps: Math.round(downloadMbps * 100) / 100,
    uploadMBps: Math.round(uploadMetrics.throughputMBps * 100) / 100,
    uploadMbps: Math.round(uploadMetrics.throughputMbps * 100) / 100,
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
