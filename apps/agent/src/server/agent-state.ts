import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_CHUNK_SIZE,
  DEFAULT_STREAM_HIGH_WATER_MARK,
  expectedChunkCount,
  PROTOCOL_VERSION,
} from "../../../../packages/protocol/src/index.js";
import type {
  ConnectedPeer,
  DeviceInfo,
  TransferRecord,
  UploadRecord,
  WsEventType,
} from "../../../../packages/shared/src/index.js";
import {
  createLogger,
  MeshDropReceiver,
  sendFile,
  type Logger,
} from "../../../../packages/transfer/src/index.js";
import { HttpError, validatePeerAddress } from "./middleware/security.js";

export interface InternalUpload extends UploadRecord {
  stagingPath: string;
}

export interface InternalTransfer extends TransferRecord {
  uploadId?: string;
  stagingPath?: string;
  peerHost?: string;
  peerHttpPort?: number;
  peerTcpPort?: number;
  callbackHost?: string;
  callbackHttpPort?: number;
  chunkSize: number;
  concurrency: number;
  abortController?: AbortController;
  lastProgressEmitMs: number;
}

export interface AgentRuntimeOptions {
  name?: string;
  host: string;
  httpPort: number;
  tcpPort: number;
  destinationDir: string;
  maxUploadBytes?: number;
  highWaterMark?: number;
  logger?: Logger;
}

function detectLanIps(): string[] {
  const ifaces = os.networkInterfaces();
  const ips: string[] = [];
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === "IPv4" && !info.internal) {
        ips.push(info.address);
      }
    }
  }
  return ips.length > 0 ? ips : ["127.0.0.1"];
}

export class AgentState {
  public readonly id: string;
  public readonly name: string;
  public readonly platform: string;
  public readonly host: string;
  public httpPort: number;
  public readonly destinationDir: string;
  public readonly stagingDir: string;
  public readonly maxUploadBytes: number;
  public readonly highWaterMark: number;
  public readonly logger: Logger;

  public readonly receiver: MeshDropReceiver;
  private readonly peers = new Map<string, ConnectedPeer>();
  private readonly uploads = new Map<string, InternalUpload>();
  private readonly transfers = new Map<string, InternalTransfer>();
  private broadcaster: ((type: WsEventType, payload: unknown) => void) | null = null;

  constructor(options: AgentRuntimeOptions) {
    this.id = crypto.randomUUID();
    this.name = options.name ?? os.hostname();
    this.platform = `${process.platform}-${process.arch}`;
    this.host = options.host;
    this.httpPort = options.httpPort;
    this.destinationDir = path.resolve(options.destinationDir);
    this.stagingDir = path.join(this.destinationDir, ".meshdrop-staging");
    this.maxUploadBytes = options.maxUploadBytes ?? 2 * 1024 * 1024 * 1024; // 2 GiB
    this.highWaterMark = options.highWaterMark ?? DEFAULT_STREAM_HIGH_WATER_MARK;
    this.logger = options.logger ?? createLogger("agent");

    this.receiver = new MeshDropReceiver({
      host: this.host,
      port: options.tcpPort,
      destinationDir: this.destinationDir,
      highWaterMark: this.highWaterMark,
      logger: this.logger,
      onChunkStored: ({ transferId, completedCount }) => {
        const rec = this.transfers.get(transferId);
        if (!rec || rec.direction !== "receive") return;
        rec.completedChunks = completedCount;
        rec.bytesTransferred = Math.min(completedCount * rec.chunkSize, rec.fileSize);
        rec.progressPct =
          rec.fileSize === 0 ? 100 : Math.min(100, Math.round((rec.bytesTransferred / rec.fileSize) * 100));
        rec.status = "transferring";
        rec.updatedAt = new Date().toISOString();
        this.emitProgressThrottled(rec);
      },
    });
  }

  public setBroadcaster(fn: (type: WsEventType, payload: unknown) => void): void {
    this.broadcaster = fn;
  }

  public emit(type: WsEventType, payload: unknown): void {
    this.broadcaster?.(type, payload);
  }

  private emitProgressThrottled(rec: InternalTransfer, force = false): void {
    const now = performance.now();
    if (!force && now - rec.lastProgressEmitMs < 150) return;
    rec.lastProgressEmitMs = now;
    this.emit("transfer.progress", this.toPublicTransfer(rec));
  }

  public async start(): Promise<void> {
    await fsp.mkdir(this.destinationDir, { recursive: true });
    await fsp.mkdir(this.stagingDir, { recursive: true });
    await this.receiver.start();
  }

  public async stop(): Promise<void> {
    for (const tr of this.transfers.values()) {
      tr.abortController?.abort();
    }
    await this.receiver.stop();
  }

  public getTcpPort(): number {
    return this.receiver.getPort();
  }

  public getLocalDeviceInfo(): DeviceInfo {
    const lanIps = detectLanIps();
    return {
      id: this.id,
      name: this.name,
      platform: this.platform,
      host: lanIps[0] ?? "127.0.0.1",
      lanIps,
      httpPort: this.httpPort,
      tcpPort: this.getTcpPort(),
      protocolVersion: PROTOCOL_VERSION,
      capabilities: ["transfer:send", "transfer:receive"],
    };
  }

  public listPeers(): ConnectedPeer[] {
    return Array.from(this.peers.values());
  }

  public getPeer(id: string): ConnectedPeer | undefined {
    return this.peers.get(id);
  }

  public registerDiscoveredPeer(info: {
    id: string;
    name: string;
    platform: string;
    host: string;
    httpPort: number;
    tcpPort: number;
    protocolVersion: number;
  }): void {
    if (info.id === this.id) return;
    const existing = this.peers.get(info.id);
    if (existing && existing.status === "connected") return;

    const peer: ConnectedPeer = {
      id: info.id,
      name: info.name,
      platform: info.platform,
      host: info.host,
      httpPort: info.httpPort,
      tcpPort: info.tcpPort,
      protocolVersion: info.protocolVersion,
      capabilities: ["transfer:send", "transfer:receive"],
      status: existing?.status ?? "discovered",
      paired: existing?.paired ?? false,
      source: existing?.source ?? "mdns",
      lastSeenAt: new Date().toISOString(),
    };
    this.peers.set(peer.id, peer);
    if (!existing) {
      this.emit("device.discovered", peer);
    }
  }

  public async connectPeer(rawHost: unknown, rawPort: unknown): Promise<ConnectedPeer> {
    const { host, port } = validatePeerAddress(rawHost, rawPort);
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}/api/health`;

    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    } catch (err) {
      throw new HttpError(
        502,
        "PEER_UNREACHABLE",
        `Could not reach MeshDrop agent at ${host}:${port}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!res.ok) {
      throw new HttpError(502, "PEER_ERROR", `Peer returned HTTP ${res.status}`);
    }

    const data = (await res.json()) as Partial<DeviceInfo>;
    if (
      typeof data.id !== "string" ||
      typeof data.name !== "string" ||
      typeof data.tcpPort !== "number" ||
      data.protocolVersion !== PROTOCOL_VERSION
    ) {
      throw new HttpError(
        400,
        "UNSUPPORTED_PROTOCOL",
        `Remote agent protocol version mismatch (expected v${PROTOCOL_VERSION})`,
      );
    }

    if (data.id === this.id) {
      throw new HttpError(400, "SELF_CONNECT", "Cannot connect an agent to itself");
    }

    const existing = this.peers.get(data.id);
    const peer: ConnectedPeer = {
      id: data.id,
      name: data.name,
      platform: typeof data.platform === "string" ? data.platform : "unknown",
      host,
      httpPort: port,
      tcpPort: data.tcpPort,
      protocolVersion: data.protocolVersion,
      capabilities: Array.isArray(data.capabilities)
        ? data.capabilities.filter((c): c is string => typeof c === "string")
        : ["transfer:send", "transfer:receive"],
      status: "connected",
      paired: existing?.paired ?? false,
      source: "manual",
      lastSeenAt: new Date().toISOString(),
    };
    this.peers.set(peer.id, peer);
    this.emit("device.connected", peer);
    return peer;
  }

  public pairPeer(peerId: string): ConnectedPeer {
    const peer = this.peers.get(peerId);
    if (!peer) {
      throw new HttpError(404, "PEER_NOT_FOUND", `Unknown peer '${peerId}'`);
    }
    peer.paired = true;
    peer.lastSeenAt = new Date().toISOString();
    this.emit("device.connected", peer);
    return peer;
  }

  public registerUpload(upload: InternalUpload): void {
    this.uploads.set(upload.uploadId, upload);
  }

  public getUpload(uploadId: string): InternalUpload | undefined {
    return this.uploads.get(uploadId);
  }

  public toPublicTransfer(tr: InternalTransfer): TransferRecord {
    return {
      id: tr.id,
      direction: tr.direction,
      status: tr.status,
      fileName: tr.fileName,
      fileSize: tr.fileSize,
      sourceDevice: tr.sourceDevice,
      targetDevice: tr.targetDevice,
      bytesTransferred: tr.bytesTransferred,
      completedChunks: tr.completedChunks,
      totalChunks: tr.totalChunks,
      progressPct: tr.progressPct,
      throughputMBps: tr.throughputMBps,
      retryCount: tr.retryCount,
      failedAttempts: tr.failedAttempts,
      sha256: tr.sha256,
      verified: tr.verified,
      ...(tr.error !== undefined ? { error: tr.error } : {}),
      createdAt: tr.createdAt,
      updatedAt: tr.updatedAt,
    };
  }

  public listTransfers(): TransferRecord[] {
    return Array.from(this.transfers.values())
      .map((t) => this.toPublicTransfer(t))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  public getTransfer(id: string): InternalTransfer | undefined {
    return this.transfers.get(id);
  }

  public async initiateTransfer(params: {
    uploadId: string;
    peerId: string;
    chunkSize?: number;
    concurrency?: number;
  }): Promise<TransferRecord> {
    const upload = this.uploads.get(params.uploadId);
    if (!upload) {
      throw new HttpError(404, "UPLOAD_NOT_FOUND", `Upload '${params.uploadId}' not found`);
    }
    const peer = this.peers.get(params.peerId);
    if (!peer || peer.status !== "connected") {
      throw new HttpError(404, "PEER_NOT_FOUND", `Connected peer '${params.peerId}' not found`);
    }

    const transferId = crypto.randomUUID();
    const chunkSize = params.chunkSize ?? DEFAULT_CHUNK_SIZE;
    const concurrency = Math.max(1, Math.min(16, params.concurrency ?? 4));
    const totalChunks = expectedChunkCount(upload.fileSize, chunkSize);
    const now = new Date().toISOString();

    const record: InternalTransfer = {
      id: transferId,
      direction: "send",
      status: "pending_approval",
      fileName: upload.fileName,
      fileSize: upload.fileSize,
      sourceDevice: { id: this.id, name: this.name },
      targetDevice: { id: peer.id, name: peer.name },
      bytesTransferred: 0,
      completedChunks: 0,
      totalChunks,
      progressPct: 0,
      throughputMBps: 0,
      retryCount: 0,
      failedAttempts: 0,
      sha256: upload.sha256,
      verified: false,
      createdAt: now,
      updatedAt: now,
      uploadId: upload.uploadId,
      stagingPath: upload.stagingPath,
      peerHost: peer.host,
      peerHttpPort: peer.httpPort,
      peerTcpPort: peer.tcpPort,
      chunkSize,
      concurrency,
      lastProgressEmitMs: 0,
    };
    this.transfers.set(transferId, record);

    // Notify remote peer so its dashboard can accept or reject explicitly
    const peerUrl = `http://${peer.host.includes(":") ? `[${peer.host}]` : peer.host}:${peer.httpPort}/api/transfers/incoming`;
    const localInfo = this.getLocalDeviceInfo();
    try {
      const res = await fetch(peerUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transferId,
          fileName: upload.fileName,
          fileSize: upload.fileSize,
          sha256: upload.sha256,
          chunkSize,
          totalChunks,
          sourceDevice: {
            id: this.id,
            name: this.name,
            platform: this.platform,
            host: peer.host === "127.0.0.1" || peer.host === "localhost" ? "127.0.0.1" : localInfo.host,
            httpPort: this.httpPort,
            tcpPort: this.getTcpPort(),
          },
        }),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) {
        record.status = "failed";
        record.error = `Peer rejected incoming request (HTTP ${res.status})`;
        record.updatedAt = new Date().toISOString();
        this.emit("transfer.failed", this.toPublicTransfer(record));
        throw new HttpError(502, "PEER_REJECTED", record.error);
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      record.status = "failed";
      record.error = `Could not contact peer: ${err instanceof Error ? err.message : String(err)}`;
      record.updatedAt = new Date().toISOString();
      peer.status = "disconnected";
      this.emit("device.disconnected", peer);
      this.emit("transfer.failed", this.toPublicTransfer(record));
      throw new HttpError(502, "PEER_UNREACHABLE", record.error);
    }

    this.emit("transfer.created", this.toPublicTransfer(record));
    return this.toPublicTransfer(record);
  }

  public registerIncomingTransfer(payload: {
    transferId: string;
    fileName: string;
    fileSize: number;
    sha256: string;
    chunkSize: number;
    totalChunks: number;
    sourceDevice: { id: string; name: string; host: string; httpPort: number };
  }): TransferRecord {
    const now = new Date().toISOString();
    const record: InternalTransfer = {
      id: payload.transferId,
      direction: "receive",
      status: "pending_approval",
      fileName: payload.fileName,
      fileSize: payload.fileSize,
      sourceDevice: { id: payload.sourceDevice.id, name: payload.sourceDevice.name },
      targetDevice: { id: this.id, name: this.name },
      bytesTransferred: 0,
      completedChunks: 0,
      totalChunks: payload.totalChunks,
      progressPct: 0,
      throughputMBps: 0,
      retryCount: 0,
      failedAttempts: 0,
      sha256: payload.sha256,
      verified: false,
      createdAt: now,
      updatedAt: now,
      callbackHost: payload.sourceDevice.host,
      callbackHttpPort: payload.sourceDevice.httpPort,
      chunkSize: payload.chunkSize,
      concurrency: 1,
      lastProgressEmitMs: 0,
    };
    this.transfers.set(record.id, record);
    this.emit("transfer.created", this.toPublicTransfer(record));
    return this.toPublicTransfer(record);
  }

  public async acceptIncomingTransfer(transferId: string): Promise<TransferRecord> {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new HttpError(404, "TRANSFER_NOT_FOUND", `Transfer '${transferId}' not found`);
    if (rec.direction !== "receive") {
      throw new HttpError(400, "INVALID_STATE", "Only incoming transfers can be accepted");
    }
    rec.status = "queued";
    rec.updatedAt = new Date().toISOString();
    this.emit("transfer.accepted", this.toPublicTransfer(rec));

    if (rec.callbackHost && rec.callbackHttpPort) {
      await this.postPeerCallback(
        rec.callbackHost,
        rec.callbackHttpPort,
        `/api/transfers/${encodeURIComponent(transferId)}/peer-decision`,
        { decision: "accept", receiverTcpPort: this.getTcpPort() },
      );
    }
    return this.toPublicTransfer(rec);
  }

  public async rejectIncomingTransfer(transferId: string, reason = "Rejected by user"): Promise<TransferRecord> {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new HttpError(404, "TRANSFER_NOT_FOUND", `Transfer '${transferId}' not found`);
    if (rec.direction !== "receive") {
      throw new HttpError(400, "INVALID_STATE", "Only incoming transfers can be rejected");
    }
    rec.status = "rejected";
    rec.error = reason;
    rec.updatedAt = new Date().toISOString();
    this.emit("transfer.rejected", this.toPublicTransfer(rec));

    if (rec.callbackHost && rec.callbackHttpPort) {
      await this.postPeerCallback(
        rec.callbackHost,
        rec.callbackHttpPort,
        `/api/transfers/${encodeURIComponent(transferId)}/peer-decision`,
        { decision: "reject", reason },
      ).catch(() => {});
    }
    return this.toPublicTransfer(rec);
  }

  public handlePeerDecision(
    transferId: string,
    decision: "accept" | "reject",
    receiverTcpPort?: number,
    reason?: string,
  ): TransferRecord {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new HttpError(404, "TRANSFER_NOT_FOUND", `Transfer '${transferId}' not found`);

    if (decision === "reject") {
      rec.status = "rejected";
      rec.error = reason ?? "Rejected by receiver";
      rec.updatedAt = new Date().toISOString();
      this.emit("transfer.rejected", this.toPublicTransfer(rec));
      return this.toPublicTransfer(rec);
    }

    if (receiverTcpPort) {
      rec.peerTcpPort = receiverTcpPort;
    }
    rec.status = "transferring";
    rec.updatedAt = new Date().toISOString();
    this.emit("transfer.accepted", this.toPublicTransfer(rec));

    void this.runOutgoingTcpTransfer(rec);
    return this.toPublicTransfer(rec);
  }

  public handlePeerProgress(
    transferId: string,
    update: Partial<Pick<TransferRecord, "status" | "bytesTransferred" | "completedChunks" | "progressPct" | "throughputMBps" | "verified" | "error">>,
  ): void {
    const rec = this.transfers.get(transferId);
    if (!rec) return;
    if (update.status) rec.status = update.status;
    if (typeof update.bytesTransferred === "number") rec.bytesTransferred = update.bytesTransferred;
    if (typeof update.completedChunks === "number") rec.completedChunks = update.completedChunks;
    if (typeof update.progressPct === "number") rec.progressPct = update.progressPct;
    if (typeof update.throughputMBps === "number") rec.throughputMBps = update.throughputMBps;
    if (typeof update.verified === "boolean") rec.verified = update.verified;
    if (typeof update.error === "string") rec.error = update.error;
    rec.updatedAt = new Date().toISOString();

    if (rec.status === "completed") {
      this.emit("transfer.completed", this.toPublicTransfer(rec));
    } else if (rec.status === "failed") {
      this.emit("transfer.failed", this.toPublicTransfer(rec));
    } else if (rec.status === "paused") {
      this.emit("transfer.paused", this.toPublicTransfer(rec));
    } else {
      this.emitProgressThrottled(rec);
    }
  }

  public pauseTransfer(transferId: string): TransferRecord {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new HttpError(404, "TRANSFER_NOT_FOUND", `Transfer '${transferId}' not found`);
    rec.abortController?.abort();
    rec.status = "paused";
    rec.updatedAt = new Date().toISOString();
    this.emit("transfer.paused", this.toPublicTransfer(rec));
    return this.toPublicTransfer(rec);
  }

  public resumeTransfer(transferId: string): TransferRecord {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new HttpError(404, "TRANSFER_NOT_FOUND", `Transfer '${transferId}' not found`);
    if (rec.direction !== "send") {
      throw new HttpError(400, "INVALID_STATE", "Resume must be triggered from the sending agent");
    }
    if (!rec.stagingPath || !rec.peerHost || !rec.peerTcpPort) {
      throw new HttpError(400, "INVALID_STATE", "Transfer cannot be resumed (missing staging or peer info)");
    }
    rec.status = "transferring";
    delete rec.error;
    rec.updatedAt = new Date().toISOString();
    this.emitProgressThrottled(rec, true);
    void this.runOutgoingTcpTransfer(rec);
    return this.toPublicTransfer(rec);
  }

  public cancelTransfer(transferId: string): TransferRecord {
    const rec = this.transfers.get(transferId);
    if (!rec) throw new HttpError(404, "TRANSFER_NOT_FOUND", `Transfer '${transferId}' not found`);
    rec.abortController?.abort();
    rec.status = "cancelled";
    rec.error = "Cancelled by user";
    rec.updatedAt = new Date().toISOString();
    this.emit("transfer.failed", this.toPublicTransfer(rec));
    return this.toPublicTransfer(rec);
  }

  private async postPeerCallback(
    host: string,
    port: number,
    routePath: string,
    body: unknown,
  ): Promise<void> {
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}${routePath}`;
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
  }

  private async runOutgoingTcpTransfer(rec: InternalTransfer): Promise<void> {
    if (!rec.stagingPath || !rec.peerHost || !rec.peerTcpPort) return;
    const controller = new AbortController();
    rec.abortController = controller;
    const startedMs = performance.now();

    try {
      const result = await sendFile({
        host: rec.peerHost,
        port: rec.peerTcpPort,
        filePath: rec.stagingPath,
        remoteFileName: rec.fileName,
        transferId: rec.id,
        mode: "chunked",
        chunkSize: rec.chunkSize,
        concurrency: rec.concurrency,
        highWaterMark: this.highWaterMark,
        precomputedSha256: rec.sha256,
        signal: controller.signal,
        logger: this.logger,
        onProgress: ({ completedChunks, totalChunks, bytesCompleted, totalBytes }) => {
          const elapsedSec = Math.max((performance.now() - startedMs) / 1000, 0.001);
          rec.completedChunks = completedChunks;
          rec.totalChunks = totalChunks;
          rec.bytesTransferred = bytesCompleted;
          rec.progressPct = totalBytes === 0 ? 100 : Math.min(100, Math.round((bytesCompleted / totalBytes) * 100));
          rec.throughputMBps = Math.round((bytesCompleted / 1_000_000 / elapsedSec) * 100) / 100;
          rec.updatedAt = new Date().toISOString();
          this.emitProgressThrottled(rec);
        },
      });

      rec.status = "completed";
      rec.bytesTransferred = result.fileSize;
      rec.completedChunks = result.totalChunks;
      rec.progressPct = 100;
      rec.throughputMBps = Math.round(result.throughputMBps * 100) / 100;
      rec.retryCount = result.retryCount;
      rec.failedAttempts = result.failedChunkAttempts;
      rec.verified = result.verified;
      rec.sha256 = result.sha256;
      rec.updatedAt = new Date().toISOString();
      this.emit("transfer.completed", this.toPublicTransfer(rec));

      if (rec.peerHttpPort) {
        void this.postPeerCallback(
          rec.peerHost,
          rec.peerHttpPort,
          `/api/transfers/${encodeURIComponent(rec.id)}/peer-progress`,
          {
            status: "completed",
            bytesTransferred: result.fileSize,
            completedChunks: result.totalChunks,
            progressPct: 100,
            throughputMBps: rec.throughputMBps,
            verified: true,
          },
        ).catch(() => {});
      }
    } catch (err) {
      if (rec.status === "paused" || rec.status === "cancelled") {
        return;
      }
      rec.status = "failed";
      rec.error = err instanceof Error ? err.message : String(err);
      rec.updatedAt = new Date().toISOString();
      this.emit("transfer.failed", this.toPublicTransfer(rec));

      if (rec.peerHttpPort) {
        void this.postPeerCallback(
          rec.peerHost,
          rec.peerHttpPort,
          `/api/transfers/${encodeURIComponent(rec.id)}/peer-progress`,
          {
            status: "failed",
            error: rec.error,
          },
        ).catch(() => {});
      }
    } finally {
      delete rec.abortController;
    }
  }
}
