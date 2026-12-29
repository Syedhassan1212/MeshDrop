import { NextRequest, NextResponse } from "next/server";
import {
  generateId,
  getSessionCookieName,
  hashInviteSecret,
  isSameOrigin,
  signSession,
  timingSafeEqualHex,
} from "@/lib/security";
import { appendRoomEvent, getRoom, getRoomIdByName, saveRoom } from "@/lib/store";

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }

  let body: { roomName?: unknown; passcode?: unknown; displayName?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body.roomName !== "string" || body.roomName.trim().length === 0) {
    return NextResponse.json({ error: "Room name is required" }, { status: 400 });
  }
  if (typeof body.passcode !== "string" || body.passcode.trim().length < 4) {
    return NextResponse.json({ error: "Passcode must be at least 4 characters" }, { status: 400 });
  }

  const roomId = await getRoomIdByName(body.roomName.trim());
  if (!roomId) {
    return NextResponse.json({ error: "Room not found or expired" }, { status: 404 });
  }

  const room = await getRoom(roomId);
  if (!room || room.closed || !room.passcodeHash) {
    return NextResponse.json({ error: "Room not found or does not allow passcode join" }, { status: 404 });
  }

  const suppliedHash = hashInviteSecret(body.passcode.trim());
  if (!timingSafeEqualHex(suppliedHash, room.passcodeHash)) {
    return NextResponse.json({ error: "Incorrect passcode" }, { status: 403 });
  }

  const currentCount = Object.keys(room.participants).length;
  if (currentCount >= room.maxParticipants) {
    return NextResponse.json(
      { error: `Room is full (max ${room.maxParticipants} participants)` },
      { status: 409 },
    );
  }

  const displayName =
    typeof body.displayName === "string" && body.displayName.trim().length > 0
      ? body.displayName.trim().slice(0, 48)
      : `Device ${currentCount + 1}`;
  const participantId = generateId("p");
  const now = new Date().toISOString();

  room.participants[participantId] = {
    id: participantId,
    name: displayName,
    role: "member",
    joinedAt: now,
    lastSeenAt: now,
    online: true,
  };

  appendRoomEvent(room, "participant.joined", {
    participant: room.participants[participantId],
  });
  await saveRoom(room);

  const sessionToken = signSession({
    roomId: room.id,
    participantId,
    role: "member",
    exp: new Date(room.expiresAt).getTime(),
  });

  const res = NextResponse.json({
    room: {
      id: room.id,
      name: room.name,
      hostId: room.hostId,
      maxParticipants: room.maxParticipants,
      expiresAt: room.expiresAt,
    },
    participantId,
  });

  res.cookies.set(getSessionCookieName(), sessionToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    expires: new Date(room.expiresAt),
  });

  return res;
}
