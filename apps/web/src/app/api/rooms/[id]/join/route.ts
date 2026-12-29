import { NextRequest, NextResponse } from "next/server";
import {
  generateId,
  getSessionCookieName,
  hashInviteSecret,
  isHttpsRequest,
  isSameOrigin,
  signSession,
  timingSafeEqualHex,
} from "@/lib/security";
import { appendRoomEvent, getRoom, saveRoom } from "@/lib/store";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }

  const { id } = await context.params;
  const room = await getRoom(id);
  if (!room || room.closed) {
    return NextResponse.json({ error: "Room not found or expired" }, { status: 404 });
  }
  if (room.inviteRevoked) {
    return NextResponse.json({ error: "Room invitation has been revoked" }, { status: 403 });
  }

  let body: { inviteSecret?: unknown; displayName?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  if (typeof body.inviteSecret !== "string" || body.inviteSecret.length < 16) {
    return NextResponse.json({ error: "Valid invitation secret required" }, { status: 403 });
  }

  const suppliedHash = hashInviteSecret(body.inviteSecret);
  if (!timingSafeEqualHex(suppliedHash, room.inviteHash)) {
    return NextResponse.json({ error: "Invalid invitation secret" }, { status: 403 });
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

  const res = NextResponse.json(
    {
      room: {
        id: room.id,
        name: room.name,
        hostId: room.hostId,
        maxParticipants: room.maxParticipants,
        expiresAt: room.expiresAt,
      },
      participantId,
    },
    { status: 200 },
  );

  res.cookies.set(getSessionCookieName(), sessionToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttpsRequest(req),
    path: "/",
    expires: new Date(room.expiresAt),
  });

  return res;
}
