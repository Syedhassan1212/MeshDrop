import { useCallback, useEffect, useRef, useState } from "react";
import { useAgentEvents } from "./hooks/useAgentEvents";
import {
  acceptTransfer,
  cancelTransfer,
  connectDevice,
  deleteDirectFile,
  fetchDevices,
  fetchDirectFiles,
  fetchTransfers,
  formatBytes,
  formatEta,
  getDirectDownloadUrl,
  getDirectInlineUrl,
  pairDevice,
  pauseTransfer,
  rejectTransfer,
  resumeTransfer,
  runWifiSpeedTest,
  startTransfer,
  uploadDirectFile,
  uploadFileStreaming,
  type DirectFileEntry,
  type FileCategory,
  type SpeedTestResult,
  type UploadProgressInfo,
} from "./services/api";
import type { ConnectedPeer, DeviceInfo, TransferRecord, WsEvent } from "./types";

type Page = "overview" | "phone" | "devices" | "send" | "transfers";

function statusClass(status: TransferRecord["status"]): string {
  switch (status) {
    case "completed":
      return "badge ok";
    case "transferring":
    case "queued":
      return "badge active";
    case "pending_approval":
    case "paused":
      return "badge warn";
    case "failed":
    case "rejected":
    case "cancelled":
      return "badge danger";
  }
}

function statusLabel(status: TransferRecord["status"]): string {
  switch (status) {
    case "pending_approval":
      return "Pending approval";
    case "queued":
      return "Queued";
    case "transferring":
      return "Transferring";
    case "paused":
      return "Paused";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "rejected":
      return "Rejected";
    case "cancelled":
      return "Cancelled";
  }
}

export function App() {
  const [page, setPage] = useState<Page>("overview");
  const [localDevice, setLocalDevice] = useState<DeviceInfo | null>(null);
  const [peers, setPeers] = useState<ConnectedPeer[]>([]);
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Manual peer connect form
  const [peerHost, setPeerHost] = useState("");
  const [peerPort, setPeerPort] = useState("7778");
  const [connectBusy, setConnectBusy] = useState(false);
  const [connectMsg, setConnectMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Send files state
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [targetPeerId, setTargetPeerId] = useState("");
  const [concurrency, setConcurrency] = useState(4);
  const [uploadProgress, setUploadProgress] = useState<Record<string, UploadProgressInfo>>({});
  const [sendBusy, setSendBusy] = useState(false);
  const [sendMsg, setSendMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Direct phone <-> PC state
  const [directFiles, setDirectFiles] = useState<DirectFileEntry[]>([]);
  const [directCategory, setDirectCategory] = useState<"all" | FileCategory>("all");
  const [previewFile, setPreviewFile] = useState<DirectFileEntry | null>(null);
  const [directUploading, setDirectUploading] = useState(false);
  const [directProgress, setDirectProgress] = useState<UploadProgressInfo | null>(null);
  const [directMsg, setDirectMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const directInputRef = useRef<HTMLInputElement | null>(null);

  // Wi-Fi speed test state
  const [speedSizeMb, setSpeedSizeMb] = useState(16);
  const [speedBusy, setSpeedBusy] = useState(false);
  const [speedStatus, setSpeedStatus] = useState<{ label: string; pct: number; liveMBps?: number } | null>(null);
  const [speedResult, setSpeedResult] = useState<SpeedTestResult | null>(null);
  const [speedError, setSpeedError] = useState<string | null>(null);

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [devRes, trRes, dirRes] = await Promise.all([
        fetchDevices(),
        fetchTransfers(),
        fetchDirectFiles(),
      ]);
      setLocalDevice(devRes.local);
      setPeers(devRes.devices);
      setTransfers(trRes.transfers);
      setDirectFiles(dirRes.files);
      const firstConnected = devRes.devices.find((d) => d.status === "connected");
      if (firstConnected) {
        setTargetPeerId((prev) => prev || firstConnected.id);
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Failed to load agent state");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    if (!previewFile) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewFile(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewFile]);

  const handleWsEvent = useCallback((ev: WsEvent) => {
    if (
      ev.type === "device.discovered" ||
      ev.type === "device.connected" ||
      ev.type === "device.disconnected"
    ) {
      const peer = ev.payload as ConnectedPeer;
      setPeers((prev) => {
        const next = prev.filter((p) => p.id !== peer.id);
        return [peer, ...next];
      });
      if (ev.type === "device.connected") {
        setTargetPeerId((prev) => prev || peer.id);
      }
      return;
    }

    if (ev.type.startsWith("transfer.")) {
      const tr = ev.payload as TransferRecord;
      setTransfers((prev) => {
        const idx = prev.findIndex((t) => t.id === tr.id);
        if (idx === -1) return [tr, ...prev];
        const copy = [...prev];
        copy[idx] = tr;
        return copy;
      });
      if (ev.type === "transfer.completed") {
        void fetchDirectFiles()
          .then((r) => setDirectFiles(r.files))
          .catch(() => {});
      }
    }
  }, []);

  const wsConnected = useAgentEvents(handleWsEvent);

  const connectedPeers = peers.filter((p) => p.status === "connected");
  const pendingIncoming = transfers.filter(
    (t) => t.direction === "receive" && t.status === "pending_approval",
  );
  const activeTransfers = transfers.filter(
    (t) => t.status === "transferring" || t.status === "queued" || t.status === "pending_approval",
  );

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    setConnectMsg(null);
    const portNum = Number(peerPort);
    if (!peerHost.trim() || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setConnectMsg({ kind: "error", text: "Enter a valid LAN IP address and port (1 to 65535)." });
      return;
    }
    setConnectBusy(true);
    try {
      const { device } = await connectDevice(peerHost.trim(), portNum);
      setPeers((prev) => [device, ...prev.filter((p) => p.id !== device.id)]);
      setTargetPeerId((prev) => prev || device.id);
      setConnectMsg({
        kind: "ok",
        text: `Connected to ${device.name} (${device.host}:${device.httpPort}).`,
      });
      setPeerHost("");
    } catch (err) {
      setConnectMsg({
        kind: "error",
        text: err instanceof Error ? err.message : "Could not connect to peer",
      });
    } finally {
      setConnectBusy(false);
    }
  };

  const handlePair = async (deviceId: string) => {
    try {
      const { device } = await pairDevice(deviceId);
      setPeers((prev) => prev.map((p) => (p.id === device.id ? device : p)));
    } catch (err) {
      setConnectMsg({
        kind: "error",
        text: err instanceof Error ? err.message : "Pairing failed",
      });
    }
  };

  const addFiles = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setSelectedFiles((prev) => [...prev, ...Array.from(files)]);
    setSendMsg(null);
  };

  const handleSendFiles = async () => {
    if (selectedFiles.length === 0) {
      setSendMsg({ kind: "error", text: "Select at least one file first." });
      return;
    }
    if (!targetPeerId) {
      setSendMsg({ kind: "error", text: "Connect and select a receiving device." });
      return;
    }
    setSendBusy(true);
    setSendMsg(null);
    try {
      for (const file of selectedFiles) {
        const key = `${file.name}-${file.size}`;
        setUploadProgress((prev) => ({
          ...prev,
          [key]: { pct: 0, loadedBytes: 0, totalBytes: file.size, speedMBps: 0, etaSeconds: null },
        }));
        const upload = await uploadFileStreaming(file, (info) => {
          setUploadProgress((prev) => ({ ...prev, [key]: info }));
        });
        const { transfer } = await startTransfer({
          uploadId: upload.uploadId,
          peerId: targetPeerId,
          concurrency,
        });
        setTransfers((prev) => [transfer, ...prev.filter((t) => t.id !== transfer.id)]);
      }
      setSelectedFiles([]);
      setUploadProgress({});
      setSendMsg({
        kind: "ok",
        text: "Transfer request sent. Waiting for receiver acceptance.",
      });
      setPage("transfers");
    } catch (err) {
      setSendMsg({
        kind: "error",
        text: err instanceof Error ? err.message : "Transfer initiation failed",
      });
    } finally {
      setSendBusy(false);
    }
  };

  const runTransferAction = async (fn: () => Promise<{ transfer: TransferRecord }>) => {
    try {
      const { transfer } = await fn();
      setTransfers((prev) => prev.map((t) => (t.id === transfer.id ? transfer : t)));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "Action failed");
    }
  };

  return (
    <div className="app-shell">
      <header className="mobile-header">
        <span className="brand-name">MeshDrop</span>
        <span className="status-line">
          <span className={`status-dot ${wsConnected ? "online" : "offline"}`} aria-hidden="true" />
          {wsConnected ? "Connected" : "Reconnecting"}
        </span>
      </header>

      <nav className="sidebar" aria-label="Main navigation">
        <div className="brand">
          <span className="brand-name">MeshDrop</span>
          <span className="brand-sub">LAN file transfer</span>
        </div>

        <div className="nav-list">
          <button
            type="button"
            className={`nav-btn ${page === "overview" ? "active" : ""}`}
            onClick={() => setPage("overview")}
          >
            <span>Overview</span>
            {pendingIncoming.length > 0 && <span className="nav-count">{pendingIncoming.length}</span>}
          </button>
          <button
            type="button"
            className={`nav-btn ${page === "phone" ? "active" : ""}`}
            onClick={() => setPage("phone")}
          >
            <span>Phone</span>
            <span className="nav-count">{directFiles.length}</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${page === "devices" ? "active" : ""}`}
            onClick={() => setPage("devices")}
          >
            <span>Devices</span>
            <span className="nav-count">{connectedPeers.length}</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${page === "send" ? "active" : ""}`}
            onClick={() => setPage("send")}
          >
            <span>Send</span>
          </button>
          <button
            type="button"
            className={`nav-btn ${page === "transfers" ? "active" : ""}`}
            onClick={() => setPage("transfers")}
          >
            <span>Transfers</span>
            {activeTransfers.length > 0 && <span className="nav-count">{activeTransfers.length}</span>}
          </button>
        </div>

        <div className="sidebar-footer">
          <span className="status-line">
            <span className={`status-dot ${wsConnected ? "online" : "offline"}`} aria-hidden="true" />
            {wsConnected ? "Agent live" : "Reconnecting"}
          </span>
          {localDevice && (
            <>
              <div>{localDevice.name}</div>
              <div className="mono">
                {localDevice.lanIps[0] ?? "127.0.0.1"}:{localDevice.httpPort}
              </div>
            </>
          )}
        </div>
      </nav>

      <main className="main-area">
        <div className="security-note">
          Unencrypted LAN prototype: transfers currently run over plain TCP/HTTP without TLS 1.3 or
          cryptographic device authentication. Use on trusted Wi-Fi only.
        </div>

        {loading && <div className="panel">Loading agent state...</div>}
        {loadError && (
          <div className="feedback error" role="alert">
            {loadError}{" "}
            <button type="button" className="btn btn-compact" onClick={() => void loadInitial()}>
              Retry
            </button>
          </div>
        )}

        {!loading && page === "overview" && (
          <>
            <div className="page-header">
              <div>
                <h1>Overview</h1>
                <p className="page-subtitle">
                  Local device status, pending requests, and recent transfer activity.
                </p>
              </div>
            </div>

            <div className="summary-row">
              <div className="summary-item">
                <div className="summary-label">Local device</div>
                <div className="summary-value">{localDevice?.name ?? "Unknown"}</div>
                <div className="row-meta mono">
                  {localDevice?.lanIps.join(", ")} (HTTP {localDevice?.httpPort} / TCP{" "}
                  {localDevice?.tcpPort})
                </div>
              </div>
              <div className="summary-item">
                <div className="summary-label">Connected devices</div>
                <div className="summary-value">{connectedPeers.length}</div>
                <div className="row-meta">{peers.length} total known</div>
              </div>
              <div className="summary-item">
                <div className="summary-label">Active transfers</div>
                <div className="summary-value">{activeTransfers.length}</div>
                <div className="row-meta">{pendingIncoming.length} awaiting acceptance</div>
              </div>
            </div>

            {pendingIncoming.length > 0 && (
              <section className="panel">
                <h2>Incoming requests awaiting acceptance</h2>
                <div className="list">
                  {pendingIncoming.map((tr) => (
                    <div key={tr.id} className="row-item">
                      <div className="row-main">
                        <div className="row-title">{tr.fileName}</div>
                        <div className="row-meta">
                          From {tr.sourceDevice.name} · <span className="mono">{formatBytes(tr.fileSize)}</span>
                        </div>
                      </div>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-primary"
                          onClick={() => void runTransferAction(() => acceptTransfer(tr.id))}
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={() => void runTransferAction(() => rejectTransfer(tr.id))}
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="panel">
              <h2>Recent transfers</h2>
              {transfers.length === 0 ? (
                <div className="empty-state">
                  No transfers yet. Connect a device on the Devices tab, then send a file.
                </div>
              ) : (
                <div className="list">
                  {transfers.slice(0, 6).map((tr) => (
                    <div key={tr.id} className="row-item">
                      <div className="row-main">
                        <div className="row-title">{tr.fileName}</div>
                        <div className="row-meta">
                          {tr.sourceDevice.name} to {tr.targetDevice.name} ·{" "}
                          <span className="mono">{formatBytes(tr.fileSize)}</span>
                          {tr.verified ? " · SHA-256 verified" : ""}
                        </div>
                      </div>
                      <span className={statusClass(tr.status)}>{statusLabel(tr.status)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {!loading && page === "phone" && (
          <>
            <div className="page-header">
              <div>
                <h1>Phone / Browser Direct</h1>
                <p className="page-subtitle">
                  Send or download files over Wi-Fi from any phone browser with zero installs.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-compact"
                onClick={() =>
                  void fetchDirectFiles()
                    .then((r) => setDirectFiles(r.files))
                    .catch((err) =>
                      setDirectMsg({
                        kind: "error",
                        text: err instanceof Error ? err.message : "Could not refresh files",
                      }),
                    )
                }
              >
                Refresh
              </button>
            </div>

            <section className="panel">
              <h2>Send a file to {localDevice?.name ?? "this PC"}</h2>
              <div className="dropzone">
                <p>Tap below to pick photos, videos, or documents from your phone or browser.</p>
                <input
                  ref={directInputRef}
                  id="direct-file-input"
                  type="file"
                  multiple
                  className="file-input-hidden"
                  onChange={(e) => {
                    const list = e.target.files;
                    if (!list || list.length === 0) return;
                    const files = Array.from(list);
                    e.target.value = "";
                    void (async () => {
                      setDirectUploading(true);
                      setDirectMsg(null);
                      try {
                        let lastName = "";
                        let lastSha = "";
                        let lastSpeed = 0;
                        for (const f of files) {
                          setDirectProgress({
                            pct: 0,
                            loadedBytes: 0,
                            totalBytes: f.size,
                            speedMBps: 0,
                            etaSeconds: null,
                          });
                          const saved = await uploadDirectFile(f, (info) => {
                            setDirectProgress(info);
                            lastSpeed = info.speedMBps;
                          });
                          lastName = saved.name;
                          lastSha = saved.sha256 ?? "";
                        }
                        const refreshed = await fetchDirectFiles();
                        setDirectFiles(refreshed.files);
                        setDirectMsg({
                          kind: "ok",
                          text:
                            files.length === 1
                              ? `Saved ${lastName} at ${lastSpeed.toFixed(1)} MB/s${lastSha ? ` (SHA-256: ${lastSha.slice(0, 12)}...)` : ""}.`
                              : `Saved ${files.length} files to ${localDevice?.name ?? "PC"}.`,
                        });
                      } catch (err) {
                        setDirectMsg({
                          kind: "error",
                          text: err instanceof Error ? err.message : "Upload failed",
                        });
                      } finally {
                        setDirectUploading(false);
                        setDirectProgress(null);
                      }
                    })();
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={directUploading}
                  onClick={() => directInputRef.current?.click()}
                >
                  {directUploading
                    ? `Uploading ${directProgress?.pct ?? 0}% (${(directProgress?.speedMBps ?? 0).toFixed(1)} MB/s)`
                    : "Choose files to send"}
                </button>
                {directProgress !== null && (
                  <>
                    <div className="progress-track" style={{ marginTop: 14 }}>
                      <div className="progress-fill" style={{ width: `${directProgress.pct}%` }} />
                    </div>
                    <div className="row-meta mono" style={{ marginTop: 6 }}>
                      {formatBytes(directProgress.loadedBytes)} /{" "}
                      {formatBytes(directProgress.totalBytes)} ·{" "}
                      {directProgress.speedMBps.toFixed(1)} MB/s (
                      {(directProgress.speedMBps * 8).toFixed(1)} Mbps)
                      {directProgress.etaSeconds !== null
                        ? ` · ${formatEta(directProgress.etaSeconds)}`
                        : ""}
                    </div>
                  </>
                )}
              </div>
              {directMsg && (
                <div className={`feedback ${directMsg.kind}`} role="status">
                  {directMsg.text}
                </div>
              )}
            </section>

            <section className="panel">
              <h2>Wi-Fi speed test (this device &lt;-&gt; {localDevice?.name ?? "PC"})</h2>
              <div className="form-row">
                <div className="field small">
                  <label htmlFor="speed-size">Test size</label>
                  <select
                    id="speed-size"
                    value={speedSizeMb}
                    disabled={speedBusy}
                    onChange={(e) => setSpeedSizeMb(Number(e.target.value))}
                  >
                    <option value={8}>8 MB</option>
                    <option value={16}>16 MB</option>
                    <option value={32}>32 MB</option>
                  </select>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={speedBusy}
                  onClick={() => {
                    setSpeedBusy(true);
                    setSpeedError(null);
                    setSpeedStatus({ label: "Starting...", pct: 0 });
                    void runWifiSpeedTest(speedSizeMb, (label, pct, liveMBps) => {
                      setSpeedStatus({
                        label,
                        pct,
                        ...(liveMBps !== undefined ? { liveMBps } : {}),
                      });
                    })
                      .then((res) => setSpeedResult(res))
                      .catch((err) =>
                        setSpeedError(err instanceof Error ? err.message : "Speed test failed"),
                      )
                      .finally(() => {
                        setSpeedBusy(false);
                        setSpeedStatus(null);
                      });
                  }}
                >
                  {speedBusy ? "Testing..." : "Run speed test"}
                </button>
              </div>

              {speedStatus && (
                <div style={{ marginTop: 12 }}>
                  <div className="row-meta mono">
                    {speedStatus.label}{" "}
                    {speedStatus.liveMBps !== undefined
                      ? `(${speedStatus.liveMBps.toFixed(1)} MB/s / ${(speedStatus.liveMBps * 8).toFixed(1)} Mbps)`
                      : ""}
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${speedStatus.pct}%` }} />
                  </div>
                </div>
              )}

              {speedError && (
                <div className="feedback error" role="alert">
                  {speedError}
                </div>
              )}

              {speedResult && (
                <div className="summary-row" style={{ marginTop: 14, marginBottom: 0 }}>
                  <div className="summary-item">
                    <div className="summary-label">Latency (ping)</div>
                    <div className="summary-value mono">{speedResult.pingMs.toFixed(1)} ms</div>
                  </div>
                  <div className="summary-item">
                    <div className="summary-label">Download (PC to device)</div>
                    <div className="summary-value mono">
                      {speedResult.downloadMBps.toFixed(1)} MB/s
                    </div>
                    <div className="row-meta mono">{speedResult.downloadMbps.toFixed(1)} Mbps</div>
                  </div>
                  <div className="summary-item">
                    <div className="summary-label">Upload (device to PC)</div>
                    <div className="summary-value mono">
                      {speedResult.uploadMBps.toFixed(1)} MB/s
                    </div>
                    <div className="row-meta mono">{speedResult.uploadMbps.toFixed(1)} Mbps</div>
                  </div>
                </div>
              )}
            </section>

            <section className="panel">
              <h2>Files available to download</h2>
              {directFiles.length > 0 && (
                <div className="category-bar" role="tablist" aria-label="Filter files by category">
                  {(
                    [
                      ["all", "All"],
                      ["images", "Images"],
                      ["videos", "Videos"],
                      ["audio", "Audio"],
                      ["documents", "Documents"],
                      ["archives", "Archives"],
                      ["other", "Other"],
                    ] as const
                  ).map(([cat, label]) => {
                    const count =
                      cat === "all"
                        ? directFiles.length
                        : directFiles.filter((f) => f.category === cat).length;
                    if (cat !== "all" && count === 0) return null;
                    return (
                      <button
                        key={cat}
                        type="button"
                        role="tab"
                        aria-selected={directCategory === cat}
                        className={`cat-btn ${directCategory === cat ? "active" : ""}`}
                        onClick={() => setDirectCategory(cat)}
                      >
                        <span>{label}</span>
                        <span className="nav-count">{count}</span>
                      </button>
                    );
                  })}
                </div>
              )}

              {(() => {
                const filtered =
                  directCategory === "all"
                    ? directFiles
                    : directFiles.filter((f) => f.category === directCategory);
                if (directFiles.length === 0) {
                  return (
                    <div className="empty-state">
                      No files in this PC&apos;s received folder yet. Upload one above or place a
                      file inside the received folder to download it on your phone.
                    </div>
                  );
                }
                if (filtered.length === 0) {
                  return (
                    <div className="empty-state">No files in the {directCategory} category.</div>
                  );
                }
                return (
                  <div className="list">
                    {filtered.map((file) => {
                      const canPreview =
                        (file.category === "images" && file.mimeType !== "image/svg+xml") ||
                        file.category === "videos" ||
                        file.category === "audio";
                      const extLabel =
                        file.name.includes(".")
                          ? file.name.slice(file.name.lastIndexOf(".") + 1, file.name.lastIndexOf(".") + 5)
                          : file.category.slice(0, 4);

                      return (
                        <div key={file.name} className="row-item">
                          {file.category === "images" && file.mimeType !== "image/svg+xml" ? (
                            <button
                              type="button"
                              className="thumb-btn"
                              aria-label={`Preview ${file.name}`}
                              onClick={() => setPreviewFile(file)}
                            >
                              <img
                                src={getDirectInlineUrl(file.name)}
                                alt={file.name}
                                className="thumb-img"
                                loading="lazy"
                                width={56}
                                height={56}
                              />
                            </button>
                          ) : file.category === "videos" ? (
                            <button
                              type="button"
                              className="thumb-btn"
                              aria-label={`Preview ${file.name}`}
                              onClick={() => setPreviewFile(file)}
                            >
                              <video
                                src={`${getDirectInlineUrl(file.name)}#t=0.5`}
                                className="thumb-img"
                                preload="metadata"
                                muted
                                playsInline
                                width={56}
                                height={56}
                              />
                            </button>
                          ) : (
                            <div className="thumb-static" aria-hidden="true">
                              {extLabel}
                            </div>
                          )}

                          <div className="row-main">
                            <div className="row-title">{file.name}</div>
                            <div className="row-meta mono">
                              {formatBytes(file.size)} · {file.category} ·{" "}
                              {new Date(file.modifiedAt).toLocaleString()}
                              {file.sha256 ? ` · SHA-256 ${file.sha256.slice(0, 10)}` : ""}
                            </div>
                          </div>
                          <div className="row-actions">
                            {canPreview && (
                              <button
                                type="button"
                                className="btn btn-compact"
                                onClick={() => setPreviewFile(file)}
                              >
                                Preview
                              </button>
                            )}
                            <a
                              className="btn btn-compact btn-primary"
                              style={{
                                textDecoration: "none",
                                display: "inline-flex",
                                alignItems: "center",
                              }}
                              href={getDirectDownloadUrl(file.name)}
                              download={file.name}
                            >
                              Download
                            </a>
                            <button
                              type="button"
                              className="btn btn-compact btn-danger"
                              onClick={() =>
                                void deleteDirectFile(file.name)
                                  .then(() => {
                                    setDirectFiles((prev) =>
                                      prev.filter((f) => f.name !== file.name),
                                    );
                                    if (previewFile?.name === file.name) setPreviewFile(null);
                                  })
                                  .catch((err) =>
                                    setDirectMsg({
                                      kind: "error",
                                      text: err instanceof Error ? err.message : "Delete failed",
                                    }),
                                  )
                              }
                            >
                              Delete
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </section>
          </>
        )}

        {!loading && page === "devices" && (
          <>
            <div className="page-header">
              <div>
                <h1>Devices</h1>
                <p className="page-subtitle">
                  Connect to another MeshDrop agent using its LAN IP address and HTTP port.
                </p>
              </div>
            </div>

            <section className="panel">
              <h2>Connect by LAN IP</h2>
              <form className="form-row" onSubmit={(e) => void handleConnect(e)}>
                <div className="field">
                  <label htmlFor="peer-host">IP address or hostname</label>
                  <input
                    id="peer-host"
                    type="text"
                    placeholder="192.168.1.11"
                    value={peerHost}
                    onChange={(e) => setPeerHost(e.target.value)}
                  />
                </div>
                <div className="field small">
                  <label htmlFor="peer-port">HTTP port</label>
                  <input
                    id="peer-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={peerPort}
                    onChange={(e) => setPeerPort(e.target.value)}
                  />
                </div>
                <button type="submit" className="btn btn-primary" disabled={connectBusy}>
                  {connectBusy ? "Connecting..." : "Connect"}
                </button>
              </form>
              {connectMsg && (
                <div className={`feedback ${connectMsg.kind}`} role="status">
                  {connectMsg.text}
                </div>
              )}
            </section>

            <section className="panel">
              <h2>Known devices</h2>
              {peers.length === 0 ? (
                <div className="empty-state">
                  No peers connected or discovered yet. Enter a peer LAN IP above to connect.
                </div>
              ) : (
                <div className="list">
                  {peers.map((peer) => (
                    <div key={peer.id} className="row-item">
                      <div className="row-main">
                        <div className="row-title">{peer.name}</div>
                        <div className="row-meta">
                          <span className="mono">
                            {peer.host}:{peer.httpPort}
                          </span>{" "}
                          · TCP <span className="mono">{peer.tcpPort}</span> · {peer.platform} · v
                          {peer.protocolVersion} · {peer.source}
                        </div>
                        <div className="row-meta">
                          Capabilities: {peer.capabilities.join(", ")}
                        </div>
                      </div>
                      <div className="row-actions">
                        <span
                          className={`badge ${
                            peer.status === "connected"
                              ? "ok"
                              : peer.status === "discovered"
                                ? "active"
                                : "danger"
                          }`}
                        >
                          {peer.status}
                        </span>
                        {peer.status === "discovered" && (
                          <button
                            type="button"
                            className="btn btn-compact btn-primary"
                            onClick={() => {
                              setPeerHost(peer.host);
                              setPeerPort(String(peer.httpPort));
                              void connectDevice(peer.host, peer.httpPort)
                                .then(({ device }) =>
                                  setPeers((prev) => [
                                    device,
                                    ...prev.filter((p) => p.id !== device.id),
                                  ]),
                                )
                                .catch((err) =>
                                  setConnectMsg({
                                    kind: "error",
                                    text: err instanceof Error ? err.message : "Connect failed",
                                  }),
                                );
                            }}
                          >
                            Connect
                          </button>
                        )}
                        {peer.status === "connected" && !peer.paired && (
                          <button
                            type="button"
                            className="btn btn-compact"
                            onClick={() => void handlePair(peer.id)}
                          >
                            Mark paired
                          </button>
                        )}
                        {peer.paired && <span className="badge ok">Paired</span>}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {!loading && page === "send" && (
          <>
            <div className="page-header">
              <div>
                <h1>Send files</h1>
                <p className="page-subtitle">
                  Files stream to your local agent first, then transfer directly peer-to-peer over TCP.
                </p>
              </div>
            </div>

            <section className="panel">
              <div
                className={`dropzone ${dragOver ? "dragover" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  addFiles(e.dataTransfer.files);
                }}
              >
                <p>Drop files here, or pick files from this device.</p>
                <input
                  ref={fileInputRef}
                  id="meshdrop-file-input"
                  type="file"
                  multiple
                  className="file-input-hidden"
                  onChange={(e) => addFiles(e.target.files)}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => fileInputRef.current?.click()}
                >
                  Choose files
                </button>
              </div>

              {selectedFiles.length > 0 && (
                <div className="list" style={{ marginTop: 14 }}>
                  {selectedFiles.map((file, idx) => {
                    const key = `${file.name}-${file.size}`;
                    const info = uploadProgress[key];
                    return (
                      <div key={`${key}-${idx}`} className="row-item">
                        <div className="row-main">
                          <div className="row-title">{file.name}</div>
                          <div className="row-meta mono">
                            {formatBytes(file.size)}
                            {info
                              ? ` · ${info.pct}% · ${info.speedMBps.toFixed(1)} MB/s${info.etaSeconds !== null && info.pct < 100 ? ` · ${formatEta(info.etaSeconds)}` : ""}`
                              : ""}
                          </div>
                          {info && (
                            <div className="progress-track">
                              <div className="progress-fill" style={{ width: `${info.pct}%` }} />
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-compact"
                          disabled={sendBusy}
                          onClick={() =>
                            setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                          }
                        >
                          Remove
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="form-row" style={{ marginTop: 16 }}>
                <div className="field">
                  <label htmlFor="target-peer">Receiver</label>
                  <select
                    id="target-peer"
                    value={targetPeerId}
                    onChange={(e) => setTargetPeerId(e.target.value)}
                  >
                    <option value="">Select connected device</option>
                    {connectedPeers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.host}:{p.httpPort})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field small">
                  <label htmlFor="concurrency-select">TCP workers</label>
                  <select
                    id="concurrency-select"
                    value={concurrency}
                    onChange={(e) => setConcurrency(Number(e.target.value))}
                  >
                    <option value={1}>1</option>
                    <option value={2}>2</option>
                    <option value={4}>4</option>
                    <option value={8}>8</option>
                    <option value={16}>16</option>
                  </select>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={sendBusy || selectedFiles.length === 0 || !targetPeerId}
                  onClick={() => void handleSendFiles()}
                >
                  {sendBusy ? "Uploading..." : "Send files"}
                </button>
              </div>

              {sendMsg && (
                <div className={`feedback ${sendMsg.kind}`} role="status">
                  {sendMsg.text}
                </div>
              )}
            </section>
          </>
        )}

        {!loading && page === "transfers" && (
          <>
            <div className="page-header">
              <div>
                <h1>Transfers</h1>
                <p className="page-subtitle">
                  Real-time progress and controls backed by the TCP transfer engine.
                </p>
              </div>
            </div>

            <section className="panel">
              {transfers.length === 0 ? (
                <div className="empty-state">
                  No transfers recorded yet. Start one from the Send tab.
                </div>
              ) : (
                <div className="list">
                  {transfers.map((tr) => (
                    <div key={tr.id} className="row-item">
                      <div className="row-main">
                        <div className="row-title">
                          {tr.fileName}{" "}
                          <span className={statusClass(tr.status)}>{statusLabel(tr.status)}</span>
                        </div>
                        <div className="row-meta">
                          {tr.sourceDevice.name} to {tr.targetDevice.name} ({tr.direction}) ·{" "}
                          <span className="mono">
                            {formatBytes(tr.bytesTransferred)} / {formatBytes(tr.fileSize)}
                          </span>{" "}
                          ({tr.progressPct}%)
                          {tr.throughputMBps > 0 ? ` · ${tr.throughputMBps.toFixed(1)} MB/s` : ""}
                          {tr.retryCount > 0 ? ` · ${tr.retryCount} retries` : ""}
                          {tr.verified ? " · SHA-256 verified" : ""}
                        </div>
                        {tr.error && (
                          <div className="row-meta" style={{ color: "var(--danger)" }}>
                            {tr.error}
                          </div>
                        )}
                        <div className="progress-track">
                          <div
                            className="progress-fill"
                            style={{ width: `${Math.min(100, Math.max(0, tr.progressPct))}%` }}
                          />
                        </div>
                      </div>

                      <div className="row-actions">
                        {tr.direction === "receive" && tr.status === "pending_approval" && (
                          <>
                            <button
                              type="button"
                              className="btn btn-compact btn-primary"
                              onClick={() => void runTransferAction(() => acceptTransfer(tr.id))}
                            >
                              Accept
                            </button>
                            <button
                              type="button"
                              className="btn btn-compact btn-danger"
                              onClick={() => void runTransferAction(() => rejectTransfer(tr.id))}
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {tr.direction === "send" && tr.status === "transferring" && (
                          <button
                            type="button"
                            className="btn btn-compact"
                            onClick={() => void runTransferAction(() => pauseTransfer(tr.id))}
                          >
                            Pause
                          </button>
                        )}
                        {tr.direction === "send" && tr.status === "paused" && (
                          <button
                            type="button"
                            className="btn btn-compact btn-primary"
                            onClick={() => void runTransferAction(() => resumeTransfer(tr.id))}
                          >
                            Resume
                          </button>
                        )}
                        {(tr.status === "transferring" ||
                          tr.status === "paused" ||
                          tr.status === "pending_approval") && (
                          <button
                            type="button"
                            className="btn btn-compact btn-danger"
                            onClick={() => void runTransferAction(() => cancelTransfer(tr.id))}
                          >
                            Cancel
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </main>

      {previewFile && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Preview ${previewFile.name}`}
          onClick={(e) => {
            if (e.target === e.currentTarget) setPreviewFile(null);
          }}
        >
          <div className="modal-card">
            <div className="modal-header">
              <span className="modal-title">{previewFile.name}</span>
              <div className="row-actions">
                <a
                  className="btn btn-compact btn-primary"
                  style={{ textDecoration: "none", display: "inline-flex", alignItems: "center" }}
                  href={getDirectDownloadUrl(previewFile.name)}
                  download={previewFile.name}
                >
                  Download
                </a>
                <button
                  type="button"
                  className="btn btn-compact"
                  onClick={() => setPreviewFile(null)}
                >
                  Close
                </button>
              </div>
            </div>
            <div className="modal-body">
              {previewFile.category === "images" && (
                <img
                  src={getDirectInlineUrl(previewFile.name)}
                  alt={previewFile.name}
                  className="preview-media"
                />
              )}
              {previewFile.category === "videos" && (
                <video
                  src={getDirectInlineUrl(previewFile.name)}
                  controls
                  autoPlay
                  playsInline
                  className="preview-media"
                />
              )}
              {previewFile.category === "audio" && (
                <audio
                  src={getDirectInlineUrl(previewFile.name)}
                  controls
                  autoPlay
                  style={{ width: "100%" }}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
