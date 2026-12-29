import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest, isSameOrigin } from "@/lib/security";
import { appendRoomEvent, getRoom, saveRoom } from "@/lib/store";

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }
  const session = getSessionFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as {
    transferId?: unknown;
    toParticipantId?: unknown;
    candidate?: unknown;
  };
  if (
    typeof body.transferId !== "string" ||
    typeof body.toParticipantId !== "string" ||
    typeof body.candidate !== "object" ||
    body.candidate === null
  ) {
    return NextResponse.json({ error: "Invalid ICE candidate payload" }, { status: 400 });
  }

  const room = await getRoom(session.roomId);
  if (!room || room.closed || !room.participants[session.participantId]) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  appendRoomEvent(
    room,
    "signal.ice",
    {
      transferId: body.transferId,
      fromParticipantId: session.participantId,
      candidate: body.candidate,
    },
    body.toParticipantId,
  );
  await saveRoom(room);
  return NextResponse.json({ ok: true });
}
