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
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const room = await getRoom(id);
  if (!room || room.closed) {
    return NextResponse.json({ error: "Room not found or expired" }, { status: 404 });
  }
  if (!room.participants[session.participantId]) {
    return NextResponse.json({ error: "Participant removed from room" }, { status: 403 });
  }

  const afterRaw = Number(req.nextUrl.searchParams.get("after") ?? "0");
  const after = Number.isFinite(afterRaw) ? afterRaw : 0;

  const events = room.events.filter(
    (ev) =>
      ev.seq > after &&
      (!ev.targetParticipantId || ev.targetParticipantId === session.participantId),
  );

  return NextResponse.json({
    events,
    lastEventSeq: room.nextEventSeq - 1,
    participants: Object.values(room.participants),
    files: Object.values(room.files),
    transfers: Object.values(room.transfers),
    messages: room.messages ?? [],
  });
}
