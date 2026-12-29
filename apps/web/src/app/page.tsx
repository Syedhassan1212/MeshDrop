"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export default function HomePage() {
  const router = useRouter();
  const [roomName, setRoomName] = useState("Home Wi-Fi Room");
  const [hostName, setHostName] = useState("");
  const [createBusy, setCreateBusy] = useState(false);

  const [joinLink, setJoinLink] = useState("");
  const [joinName, setJoinName] = useState("");
  const [joinBusy, setJoinBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setCreateBusy(true);
    try {
      const res = await fetch("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: roomName.trim() || "LAN Room",
          displayName: hostName.trim() || "Host Device",
        }),
      });
      const data = (await res.json()) as {
        room?: { id: string };
        inviteSecret?: string;
        error?: string;
      };
      if (!res.ok || !data.room || !data.inviteSecret) {
        throw new Error(data.error ?? "Failed to create room");
      }
      // Put the high-entropy invitation secret in the URL #fragment so it is never sent to Vercel.
      router.push(`/room/${data.room.id}#${data.inviteSecret}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create room");
    } finally {
      setCreateBusy(false);
    }
  };

  const handleJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    let roomId = "";
    let secret = "";

    try {
      const parsed = new URL(joinLink.trim());
      const match = /\/room\/([^/?#]+)/.exec(parsed.pathname);
      roomId = match?.[1] ?? "";
      secret = parsed.hash.replace(/^#/, "");
    } catch {
      setError("Paste a full room invite link (including the #secret part).");
      return;
    }

    if (!roomId || !secret) {
      setError("Invite link is missing the room ID or #secret.");
      return;
    }

    setJoinBusy(true);
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          inviteSecret: secret,
          displayName: joinName.trim() || "Joined Device",
        }),
      });
      const data = (await res.json()) as { error?: string };
      if (!res.ok) {
        throw new Error(data.error ?? "Could not join room");
      }
      router.push(`/room/${roomId}#${secret}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to join room");
    } finally {
      setJoinBusy(false);
    }
  };

  return (
    <main className="container">
      <header className="topbar">
        <span className="brand">MeshDrop v2.0</span>
        <span className="badge ok">Vercel control plane + WebRTC LAN data plane</span>
      </header>

      <div className="notice">
        Files stay on their original devices and transfer directly over WebRTC with end-to-end
        AES-256-GCM encryption. Vercel coordinates rooms and signaling only.
      </div>

      {error && (
        <div className="notice error" role="alert">
          {error}
        </div>
      )}

      <div className="grid-2">
        <section className="panel">
          <h1>Create a temporary room</h1>
          <p className="muted">
            Up to 8 devices per room. Rooms expire automatically after 2 hours.
          </p>
          <form onSubmit={(e) => void handleCreate(e)}>
            <div className="field">
              <label htmlFor="room-name">Room name</label>
              <input
                id="room-name"
                value={roomName}
                onChange={(e) => setRoomName(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="host-name">Your device name</label>
              <input
                id="host-name"
                placeholder="e.g. Fedora Laptop"
                value={hostName}
                onChange={(e) => setHostName(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={createBusy}>
              {createBusy ? "Creating..." : "Create room"}
            </button>
          </form>
        </section>

        <section className="panel">
          <h1>Join a room</h1>
          <p className="muted">
            Paste the invitation link shared by the room host.
          </p>
          <form onSubmit={(e) => void handleJoin(e)}>
            <div className="field">
              <label htmlFor="join-link">Invitation link</label>
              <input
                id="join-link"
                placeholder="https://.../room/...#..."
                value={joinLink}
                onChange={(e) => setJoinLink(e.target.value)}
                required
              />
            </div>
            <div className="field">
              <label htmlFor="join-name">Your device name</label>
              <input
                id="join-name"
                placeholder="e.g. Pixel Phone"
                value={joinName}
                onChange={(e) => setJoinName(e.target.value)}
              />
            </div>
            <button type="submit" className="btn btn-primary" disabled={joinBusy}>
              {joinBusy ? "Joining..." : "Join room"}
            </button>
          </form>
        </section>
      </div>
    </main>
  );
}
