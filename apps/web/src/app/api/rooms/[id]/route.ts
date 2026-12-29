import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest } from "@/lib/security";
import { getRoom } from "@/lib/store";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const { id } = await context.params;
  const session = getSessionFromRequest(req);
  if (!session || session.roomId !== id) {
    return NextResponse.json({ error: "Unauthorized room access" }, { status: 401 });
  }

  const room = await getRoom(id);
  if (!room || room.closed) {
    return NextResponse.json({ error: "Room not found or expired" }, { status: 404 });
  }

  if (!room.participants[session.participantId]) {
    return NextResponse.json({ error: "Participant is no longer in this room" }, { status: 403 });
  }

  return NextResponse.json({
    room: {
      id: room.id,
      name: room.name,
      hostId: room.hostId,
      inviteRevoked: room.inviteRevoked,
      maxParticipants: room.maxParticipants,
      createdAt: room.createdAt,
      expiresAt: room.expiresAt,
      closed: room.closed,
    },
    me: room.participants[session.participantId],
    participants: Object.values(room.participants),
    files: Object.values(room.files),
    transfers: Object.values(room.transfers),
    messages: room.messages ?? [],
    lastEventSeq: room.nextEventSeq - 1,
  });
}
