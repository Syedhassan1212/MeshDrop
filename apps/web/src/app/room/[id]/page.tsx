"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { deriveRoomKey, sha256HexFromBlob } from "@/lib/crypto-client";
import type {
  PeerDiagnostics,
  RoomEvent,
  RoomMessage,
  RoomParticipant,
  SharedFileMeta,
  TransferRequestRecord,
} from "@/lib/types";
import {
  attachReceiverDataChannel,
  createLanPeerConnection,
  sendFileOverDataChannel,
} from "@/lib/webrtc-transfer";

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, idx)).toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export default function RoomPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const roomId = params.id;

  const [inviteSecret, setInviteSecret] = useState("");
  const [roomKey, setRoomKey] = useState<CryptoKey | null>(null);
  const [roomName, setRoomName] = useState("Loading...");
  const [expiresAt, setExpiresAt] = useState("");
  const [me, setMe] = useState<RoomParticipant | null>(null);
  const [participants, setParticipants] = useState<RoomParticipant[]>([]);
  const [files, setFiles] = useState<SharedFileMeta[]>([]);
  const [transfers, setTransfers] = useState<TransferRequestRecord[]>([]);
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [chatText, setChatText] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [hiddenTransferIds, setHiddenTransferIds] = useState<Set<string>>(() => new Set());
  const [progress, setProgress] = useState<
    Record<string, { pct: number; mbps: number; bytes: number; total: number; direction: "upload" | "download" }>
  >({});
  const [diagnostics, setDiagnostics] = useState<Record<string, PeerDiagnostics>>({});
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const localFilesRef = useRef<Map<string, File>>(new Map());
  const peersRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const autoAcceptedRef = useRef<Set<string>>(new Set());
  const transfersRef = useRef<TransferRequestRecord[]>([]);
  const lastSeqRef = useRef(0);

  useEffect(() => {
    transfersRef.current = transfers;
  }, [transfers]);

  // Extract secret from URL #fragment (never sent to server)
  useEffect(() => {
    const hash = window.location.hash.replace(/^#/, "");
    if (!hash) {
      setError("Missing invitation secret in URL (#fragment). Re-open the full invite link.");
      return;
    }
    setInviteSecret(hash);
    void deriveRoomKey(hash, roomId).then(setRoomKey);
  }, [roomId]);

  const loadRoom = useCallback(async () => {
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`, { cache: "no-store" });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      setError(data.error ?? "Unable to load room (are you authorized?)");
      return;
    }
    const data = (await res.json()) as {
      room: { name: string; expiresAt: string };
      me: RoomParticipant;
      participants: RoomParticipant[];
      files: SharedFileMeta[];
      transfers: TransferRequestRecord[];
      messages?: RoomMessage[];
      lastEventSeq: number;
    };
    setRoomName(data.room.name);
    setExpiresAt(data.room.expiresAt);
    setMe(data.me);
    setParticipants(data.participants);
    setFiles(data.files);
    setTransfers(data.transfers);
    if (data.messages) setMessages(data.messages);
    lastSeqRef.current = data.lastEventSeq;
  }, [roomId]);

  useEffect(() => {
    void loadRoom();
  }, [loadRoom]);

  const handleSignalingEvent = useCallback(
    async (ev: RoomEvent) => {
      if (ev.type === "signal.offer") {
        const transferId = String(ev.payload.transferId);
        const fromId = String(ev.payload.fromParticipantId);
        const sdp = ev.payload.sdp as RTCSessionDescriptionInit;
        const tr = transfersRef.current.find((t) => t.id === transferId);
        if (!tr) return;

        const pc = createLanPeerConnection();
        peersRef.current.set(transferId, pc);
        pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      setStatusMsg(`WebRTC connection (${tr.fileName}): ${state}`);
      if (state === "failed" || state === "disconnected") {
        setError(
          `Direct WebRTC connection ${state} for ${tr.fileName}. Ensure both devices are on the same Wi-Fi without AP isolation.`,
        );
      }
    };

    pc.onicecandidate = (iceEv) => {
          if (!iceEv.candidate) return;
          void fetch("/api/signaling/ice", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              transferId,
              toParticipantId: fromId,
              candidate: iceEv.candidate.toJSON(),
            }),
          });
        };
        pc.ondatachannel = (dcEv) => {
          attachReceiverDataChannel({
            pc,
            dc: dcEv.channel,
            transferId,
            expectedSha256: tr.fileSha256,
            expectedSize: tr.fileSize,
            roomKey,
            callbacks: {
              onProgress: ({ bytesTransferred, totalBytes, pct, throughputMBps }) =>
                setProgress((p) => ({
                  ...p,
                  [transferId]: {
                    pct,
                    mbps: throughputMBps,
                    bytes: bytesTransferred,
                    total: totalBytes,
                    direction: "download",
                  },
                })),
              onDiagnostics: (diag) =>
                setDiagnostics((d) => ({ ...d, [transferId]: diag })),
              onComplete: ({ verified }) => {
                setStatusMsg(
                  verified
                    ? `Downloaded and SHA-256 verified ${tr.fileName}.`
                    : `Verification failed for ${tr.fileName}.`,
                );
              },
              onError: (err) => setError(err.message),
            },
          });
        };

        await pc.setRemoteDescription(sdp);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await fetch("/api/signaling/answer", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            transferId,
            toParticipantId: fromId,
            sdp: answer,
          }),
        });
      } else if (ev.type === "signal.answer") {
        const transferId = String(ev.payload.transferId);
        const sdp = ev.payload.sdp as RTCSessionDescriptionInit;
        const pc = peersRef.current.get(transferId);
        if (pc) {
          await pc.setRemoteDescription(sdp);
        }
      } else if (ev.type === "signal.ice") {
        const transferId = String(ev.payload.transferId);
        const candidate = ev.payload.candidate as RTCIceCandidateInit;
        const pc = peersRef.current.get(transferId);
        if (pc && candidate) {
          await pc.addIceCandidate(candidate).catch(() => {});
        }
      }
    },
    [roomKey, transfers],
  );

  // Poll Vercel control-plane events cleanly (survives serverless restarts)
  useEffect(() => {
    if (!me) return;
    const timer = window.setInterval(async () => {
      try {
        const res = await fetch(
          `/api/rooms/${encodeURIComponent(roomId)}/events?after=${lastSeqRef.current}`,
          { cache: "no-store" },
        );
        if (!res.ok) return;
        const data = (await res.json()) as {
          events: RoomEvent[];
          lastEventSeq: number;
          participants: RoomParticipant[];
          files: SharedFileMeta[];
          transfers: TransferRequestRecord[];
          messages?: RoomMessage[];
        };
        setParticipants(data.participants);
        setFiles(data.files);
        transfersRef.current = data.transfers;
        setTransfers(data.transfers);
        if (data.messages) setMessages(data.messages);
        if (data.lastEventSeq > lastSeqRef.current) {
          lastSeqRef.current = data.lastEventSeq;
        }
        for (const ev of data.events) {
          if (ev.type.startsWith("signal.")) {
            await handleSignalingEvent(ev);
          }
        }
      } catch {
        // Transient network hiccup; next poll retries automatically
      }
    }, 1500);

    return () => window.clearInterval(timer);
  }, [me, roomId, handleSignalingEvent]);

  const handleShareFile = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError(null);
    for (const file of Array.from(fileList)) {
      const sha256 = await sha256HexFromBlob(file);
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/files`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          sha256,
        }),
      });
      const data = (await res.json()) as { file?: SharedFileMeta; error?: string };
      if (!res.ok || !data.file) {
        setError(data.error ?? "Failed to advertise file");
        continue;
      }
      localFilesRef.current.set(data.file.id, file);
      setFiles((prev) => [data.file!, ...prev]);
    }
    setStatusMsg("File advertised in room pool (stays on your device until requested).");
  };

  const handleRequestDownload = async (fileId: string) => {
    setError(null);
    const res = await fetch("/api/transfers/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileId }),
    });
    const data = (await res.json()) as { transfer?: TransferRequestRecord; error?: string };
    if (!res.ok || !data.transfer) {
      setError(data.error ?? "Could not request file");
      return;
    }
    setTransfers((prev) => [data.transfer!, ...prev]);
    setStatusMsg(`Starting direct WebRTC download of ${data.transfer.fileName}...`);
  };

  const handleAcceptRequest = async (tr: TransferRequestRecord) => {
    const localFile = localFilesRef.current.get(tr.fileId);
    if (!localFile) {
      setError("Original file is no longer loaded in this browser tab.");
      return;
    }

    const res = await fetch(`/api/transfers/${encodeURIComponent(tr.id)}/accept`, {
      method: "POST",
    });
    if (!res.ok) {
      setError("Failed to accept request");
      return;
    }

    const pc = createLanPeerConnection();
    peersRef.current.set(tr.id, pc);
    const dc = pc.createDataChannel(`meshdrop-${tr.id}`, { ordered: true });

    pc.oniceconnectionstatechange = () => {
      const state = pc.iceConnectionState;
      setStatusMsg(`WebRTC connection (${tr.fileName}): ${state}`);
      if (state === "failed" || state === "disconnected") {
        setError(
          `Direct WebRTC connection ${state} for ${tr.fileName}. Ensure both devices are on the same Wi-Fi without AP isolation.`,
        );
      }
    };

    pc.onicecandidate = (iceEv) => {
      if (!iceEv.candidate) return;
      void fetch("/api/signaling/ice", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transferId: tr.id,
          toParticipantId: tr.receiverId,
          candidate: iceEv.candidate.toJSON(),
        }),
      });
    };

    dc.onopen = () => {
      void sendFileOverDataChannel({
        pc,
        dc,
        file: localFile,
        transferId: tr.id,
        roomKey,
        callbacks: {
          onProgress: ({ bytesTransferred, totalBytes, pct, throughputMBps }) =>
            setProgress((p) => ({
              ...p,
              [tr.id]: {
                pct,
                mbps: throughputMBps,
                bytes: bytesTransferred,
                total: totalBytes,
                direction: "upload",
              },
            })),
          onDiagnostics: (diag) =>
            setDiagnostics((d) => ({ ...d, [tr.id]: diag })),
          onComplete: () => setStatusMsg(`Finished sending ${tr.fileName} over WebRTC.`),
          onError: (err) => setError(err.message),
        },
      });
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await fetch("/api/signaling/offer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        transferId: tr.id,
        toParticipantId: tr.receiverId,
        sdp: offer,
      }),
    });
  };

  const handleRejectRequest = async (id: string) => {
    await fetch(`/api/transfers/${encodeURIComponent(id)}/reject`, { method: "POST" });
  };

  // Automatically start sending whenever another device requests a file you shared
  useEffect(() => {
    if (!me) return;
    for (const tr of transfers) {
      if (
        tr.senderId === me.id &&
        (tr.status === "accepted" || tr.status === "pending") &&
        !autoAcceptedRef.current.has(tr.id) &&
        localFilesRef.current.has(tr.fileId)
      ) {
        autoAcceptedRef.current.add(tr.id);
        void handleAcceptRequest(tr);
      }
    }
  }, [me, roomKey, transfers]);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    const text = chatText.trim();
    if (!text) return;
    setChatBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      });
      const data = (await res.json()) as { message?: RoomMessage; error?: string };
      if (!res.ok || !data.message) {
        throw new Error(data.error ?? "Failed to send message");
      }
      setMessages((prev) => [...prev, data.message!]);
      setChatText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send message");
    } finally {
      setChatBusy(false);
    }
  };

  const handleLeave = async () => {
    await fetch(`/api/rooms/${encodeURIComponent(roomId)}/leave`, { method: "POST" });
    router.push("/");
  };

  const inviteUrl =
    typeof window !== "undefined" && inviteSecret
      ? `${window.location.origin}/room/${roomId}#${inviteSecret}`
      : "";

  return (
    <main className="container">
      <header className="topbar">
        <div>
          <Link href="/" className="brand">
            MeshDrop v2.0
          </Link>
          <div className="muted">
            {roomName} {expiresAt ? `· expires ${new Date(expiresAt).toLocaleTimeString()}` : ""}
          </div>
        </div>
        <button type="button" className="btn btn-compact btn-danger" onClick={() => void handleLeave()}>
          Leave room
        </button>
      </header>

      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}
      {statusMsg && (
        <div className="notice" role="status">
          {statusMsg}
        </div>
      )}

      {inviteUrl && (
        <section className="panel">
          <h2>Invite link (includes #secret for E2EE)</h2>
          <div className="row" style={{ marginTop: 0 }}>
            <span className="mono" style={{ overflowWrap: "anywhere", flex: 1 }}>
              {inviteUrl}
            </span>
            <button
              type="button"
              className="btn btn-compact btn-primary"
              onClick={() => {
                void navigator.clipboard.writeText(inviteUrl).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 2000);
                });
              }}
            >
              {copied ? "Copied" : "Copy link"}
            </button>
          </div>
        </section>
      )}

      <div className="grid-2">
        <section className="panel">
          <h2>Participants ({participants.length})</h2>
          {participants.map((p) => (
            <div key={p.id} className="row">
              <span>
                <strong>{p.name}</strong> {p.id === me?.id ? "(you)" : ""}
              </span>
              <span className={`badge ${p.role === "host" ? "active" : "ok"}`}>{p.role}</span>
            </div>
          ))}
        </section>

        <section className="panel">
          <h2>Share file into room pool</h2>
          <p className="muted">
            File metadata is listed for room members. Downloads start automatically over WebRTC.
          </p>
          <input type="file" multiple onChange={(e) => void handleShareFile(e.target.files)} />
        </section>
      </div>

      <section className="panel">
        <h2>Shared file pool ({files.length})</h2>
        {files.length === 0 ? (
          <p className="muted">No files shared yet.</p>
        ) : (
          files.map((f) => (
            <div key={f.id} className="row">
              <div>
                <strong>{f.name}</strong>
                <div className="muted mono">
                  {formatBytes(f.size)} · owner: {f.ownerName} · SHA-256 {f.sha256.slice(0, 10)}
                </div>
              </div>
              {f.ownerId === me?.id ? (
                <span className="badge active">Shared by you</span>
              ) : (
                <button
                  type="button"
                  className="btn btn-compact btn-primary"
                  onClick={() => void handleRequestDownload(f.id)}
                >
                  Download
                </button>
              )}
            </div>
          ))
        )}
      </section>

      <section className="panel">
        <h2>Room chat ({messages.length})</h2>
        <div
          style={{
            maxHeight: 240,
            overflowY: "auto",
            display: "flex",
            flexDirection: "column",
            gap: 8,
            marginBottom: 12,
          }}
        >
          {messages.length === 0 ? (
            <p className="muted">No messages yet. Say hello to everyone in this room.</p>
          ) : (
            messages.map((m) => (
              <div key={m.id} className="row" style={{ marginTop: 0, alignItems: "flex-start" }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: "0.82rem" }}>
                    <strong>{m.senderName}</strong>{" "}
                    <span className="muted mono">
                      {new Date(m.createdAt).toLocaleTimeString()}
                    </span>
                  </div>
                  <div style={{ overflowWrap: "anywhere" }}>{m.text}</div>
                </div>
              </div>
            ))
          )}
        </div>
        <form
          onSubmit={(e) => void handleSendMessage(e)}
          style={{ display: "flex", gap: 8, flexWrap: "wrap" }}
        >
          <input
            type="text"
            placeholder="Type a message..."
            value={chatText}
            onChange={(e) => setChatText(e.target.value)}
            style={{
              flex: 1,
              minWidth: 180,
              minHeight: 44,
              padding: "8px 12px",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius)",
            }}
          />
          <button type="submit" className="btn btn-primary" disabled={chatBusy || !chatText.trim()}>
            {chatBusy ? "Sending..." : "Send"}
          </button>
        </form>
      </section>

      <section className="panel">
        <h2>Downloads &amp; speed</h2>
        {transfers.filter((tr) => !hiddenTransferIds.has(tr.id)).length === 0 ? (
          <p className="muted">No active downloads yet.</p>
        ) : (
          transfers
            .filter((tr) => !hiddenTransferIds.has(tr.id))
            .map((tr) => {
              const p = progress[tr.id];
              const d = diagnostics[tr.id];
              return (
                <div key={tr.id} className="row" style={{ flexDirection: "column", alignItems: "stretch" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <span>
                      <strong>{tr.fileName}</strong> ({tr.senderName} to {tr.receiverName})
                    </span>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <span className="badge active">{tr.status}</span>
                      <button
                        type="button"
                        className="btn btn-compact"
                        onClick={() =>
                          setHiddenTransferIds((prev) => {
                            const next = new Set(prev);
                            next.add(tr.id);
                            return next;
                          })
                        }
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                  {p && (
                    <>
                      <div className="progress-track">
                        <div className="progress-fill" style={{ width: `${p.pct}%` }} />
                      </div>
                      <div className="muted mono">
                        {p.direction === "upload" ? "Uploaded" : "Downloaded"}{" "}
                        {formatBytes(p.bytes)} / {formatBytes(p.total)} ({p.pct}%) ·{" "}
                        {p.mbps.toFixed(1)} MB/s ({(p.mbps * 8).toFixed(1)} Mbps)
                      </div>
                    </>
                  )}
                {d && (
                  <div className="muted mono">
                    Path: {d.networkPath} ({d.candidateType}) · ICE: {d.iceState} · DC:{" "}
                    {d.dataChannelState}
                    {d.rttMs !== null ? ` · RTT ${d.rttMs} ms` : ""}
                  </div>
                )}
                {tr.senderId === me?.id && tr.status === "pending" && (
                  <div style={{ display: "flex", gap: 8 }}>
                    <button
                      type="button"
                      className="btn btn-compact btn-primary"
                      onClick={() => void handleAcceptRequest(tr)}
                    >
                      Approve &amp; send
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact btn-danger"
                      onClick={() => void handleRejectRequest(tr.id)}
                    >
                      Reject
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
    </main>
  );
}
