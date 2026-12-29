export const MAX_ROOM_PARTICIPANTS = 8;
export const DEFAULT_ROOM_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
export const DEFAULT_CHUNK_SIZE_BYTES = 64 * 1024; // 64 KiB

export interface RoomParticipant {
  id: string;
  name: string;
  role: "host" | "member";
  joinedAt: string;
  lastSeenAt: string;
  online: boolean;
}

export interface SharedFileMeta {
  id: string;
  roomId: string;
  ownerId: string;
  ownerName: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  available: boolean;
  createdAt: string;
}

export type TransferRequestStatus =
  | "pending"
  | "accepted"
  | "rejected"
  | "transferring"
  | "completed"
  | "failed"
  | "cancelled";

export interface TransferRequestRecord {
  id: string;
  roomId: string;
  fileId: string;
  fileName: string;
  fileSize: number;
  fileSha256: string;
  senderId: string;
  senderName: string;
  receiverId: string;
  receiverName: string;
  status: TransferRequestStatus;
  createdAt: string;
  updatedAt: string;
}

export interface RoomEvent {
  seq: number;
  type:
    | "participant.joined"
    | "participant.left"
    | "participant.removed"
    | "file.added"
    | "file.removed"
    | "transfer.requested"
    | "transfer.accepted"
    | "transfer.rejected"
    | "signal.offer"
    | "signal.answer"
    | "signal.ice"
    | "message.sent"
    | "room.closed";
  ts: string;
  targetParticipantId?: string;
  payload: Record<string, unknown>;
}

export interface RoomMessage {
  id: string;
  senderId: string;
  senderName: string;
  text: string;
  createdAt: string;
}

export interface RoomRecord {
  id: string;
  name: string;
  hostId: string;
  /** SHA-256 hash of the high-entropy invitation secret. Plaintext secret is never stored. */
  inviteHash: string;
  /** Optional SHA-256 hash of the room passcode for joining by name + passcode. */
  passcodeHash?: string;
  inviteRevoked: boolean;
  maxParticipants: number;
  createdAt: string;
  expiresAt: string;
  closed: boolean;
  participants: Record<string, RoomParticipant>;
  files: Record<string, SharedFileMeta>;
  transfers: Record<string, TransferRequestRecord>;
  messages?: RoomMessage[];
  nextEventSeq: number;
  events: RoomEvent[];
}

export interface SessionPayload {
  roomId: string;
  participantId: string;
  role: "host" | "member";
  exp: number;
}

export interface PeerDiagnostics {
  transferId: string;
  iceState: RTCIceConnectionState;
  dataChannelState: RTCDataChannelState | "none";
  networkPath: "lan-direct" | "direct-other" | "failed" | "connecting";
  candidateType: string;
  rttMs: number | null;
  setupDurationMs: number | null;
  throughputMBps: number;
}
