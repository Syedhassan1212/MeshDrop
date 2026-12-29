import { NextRequest, NextResponse } from "next/server";
import {
  generateId,
  generateInviteSecret,
  generateRoomId,
  getSessionCookieName,
  hashInviteSecret,
  isSameOrigin,
  signSession,
} from "@/lib/security";
import { isDurableStoreConfigured, saveRoom, saveRoomNameIndex } from "@/lib/store";
import {
  DEFAULT_ROOM_TTL_MS,
  MAX_ROOM_PARTICIPANTS,
  type RoomRecord,
} from "@/lib/types";

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }

  let body: { name?: unknown; passcode?: unknown; displayName?: unknown; ttlMinutes?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const roomName =
    typeof body.name === "string" && body.name.trim().length > 0
      ? body.name.trim().slice(0, 64)
      : "LAN Room";
  const passcode =
    typeof body.passcode === "string" && body.passcode.trim().length > 0
      ? body.passcode.trim()
      : "";
  if (passcode.length > 0 && passcode.length < 4) {
    return NextResponse.json({ error: "Passcode must be at least 4 characters" }, { status: 400 });
  }
  const displayName =
    typeof body.displayName === "string" && body.displayName.trim().length > 0
      ? body.displayName.trim().slice(0, 48)
      : "Host Device";
  const ttlMs =
    typeof body.ttlMinutes === "number" && body.ttlMinutes >= 15 && body.ttlMinutes <= 720
      ? body.ttlMinutes * 60 * 1000
      : DEFAULT_ROOM_TTL_MS;

  const roomId = generateRoomId();
  const inviteSecret = generateInviteSecret();
  const hostId = generateId("p");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);

  const room: RoomRecord = {
    id: roomId,
    name: roomName,
    hostId,
    inviteHash: hashInviteSecret(inviteSecret),
    ...(passcode ? { passcodeHash: hashInviteSecret(passcode) } : {}),
    inviteRevoked: false,
    maxParticipants: MAX_ROOM_PARTICIPANTS,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    closed: false,
    participants: {
      [hostId]: {
        id: hostId,
        name: displayName,
        role: "host",
        joinedAt: now.toISOString(),
        lastSeenAt: now.toISOString(),
        online: true,
      },
    },
    files: {},
    transfers: {},
    nextEventSeq: 1,
    events: [],
  };

  await saveRoom(room);
  if (passcode) {
    await saveRoomNameIndex(roomName, roomId, Math.ceil(ttlMs / 1000));
  }

  const sessionToken = signSession({
    roomId,
    participantId: hostId,
    role: "host",
    exp: expiresAt.getTime(),
  });

  const res = NextResponse.json(
    {
      room: {
        id: room.id,
        name: room.name,
        hostId: room.hostId,
        maxParticipants: room.maxParticipants,
        createdAt: room.createdAt,
        expiresAt: room.expiresAt,
      },
      participantId: hostId,
      inviteSecret,
      durableStore: isDurableStoreConfigured(),
    },
    { status: 201 },
  );

  res.cookies.set(getSessionCookieName(), sessionToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: expiresAt,
  });

  return res;
}
