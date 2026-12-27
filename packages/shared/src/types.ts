export interface DeviceInfo {
  id: string;
  name: string;
  platform: string;
  host: string;
  lanIps: string[];
  httpPort: number;
  tcpPort: number;
  protocolVersion: number;
  capabilities: string[];
}

export interface ConnectedPeer {
  id: string;
  name: string;
  platform: string;
  host: string;
  httpPort: number;
  tcpPort: number;
  protocolVersion: number;
  capabilities: string[];
  status: "connected" | "disconnected" | "discovered";
  paired: boolean;
  source: "manual" | "mdns";
  lastSeenAt: string;
}

export type TransferStatus =
  | "pending_approval"
  | "queued"
  | "transferring"
  | "paused"
  | "completed"
  | "failed"
  | "rejected"
  | "cancelled";

export type TransferDirection = "send" | "receive";

export interface TransferRecord {
  id: string;
  direction: TransferDirection;
  status: TransferStatus;
  fileName: string;
  fileSize: number;
  sourceDevice: { id: string; name: string };
  targetDevice: { id: string; name: string };
  bytesTransferred: number;
  completedChunks: number;
  totalChunks: number;
  progressPct: number;
  throughputMBps: number;
  retryCount: number;
  failedAttempts: number;
  sha256: string;
  verified: boolean;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UploadRecord {
  uploadId: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  createdAt: string;
}

export type WsEventType =
  | "device.discovered"
  | "device.connected"
  | "device.disconnected"
  | "transfer.created"
  | "transfer.accepted"
  | "transfer.rejected"
  | "transfer.progress"
  | "transfer.paused"
  | "transfer.failed"
  | "transfer.completed";

export interface WsEvent<T = unknown> {
  type: WsEventType;
  ts: string;
  payload: T;
}
