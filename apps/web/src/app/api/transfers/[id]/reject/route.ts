import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest, isSameOrigin } from "@/lib/security";
import { appendRoomEvent, getRoom, saveRoom } from "@/lib/store";

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }
  const { id } = await context.params;
  const session = getSessionFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const room = await getRoom(session.roomId);
  if (!room || room.closed) {
    return NextResponse.json({ error: "Room not found" }, { status: 404 });
  }
  const transfer = room.transfers[id];
  if (!transfer) {
    return NextResponse.json({ error: "Transfer not found" }, { status: 404 });
  }
  if (transfer.senderId !== session.participantId) {
    return NextResponse.json({ error: "Only the file owner can reject" }, { status: 403 });
  }

  transfer.status = "rejected";
  transfer.updatedAt = new Date().toISOString();
  appendRoomEvent(room, "transfer.rejected", { transfer }, transfer.receiverId);
  await saveRoom(room);

  return NextResponse.json({ transfer });
}
