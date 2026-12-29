import { NextRequest, NextResponse } from "next/server";
import { getSessionFromRequest, isSameOrigin } from "@/lib/security";
import { appendRoomEvent, getRoom, saveRoom } from "@/lib/store";

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string; fileId: string }> },
) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }
  const { id, fileId } = await context.params;
  const session = getSessionFromRequest(req);
  if (!session || session.roomId !== id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const room = await getRoom(id);
  if (!room || room.closed) {
    return NextResponse.json({ error: "Room not found" }, { status: 404 });
  }
  const file = room.files[fileId];
  if (!file) {
    return NextResponse.json({ error: "File not found" }, { status: 404 });
  }
  if (file.ownerId !== session.participantId && session.role !== "host") {
    return NextResponse.json({ error: "Only the file owner or host can remove it" }, { status: 403 });
  }

  delete room.files[fileId];
  appendRoomEvent(room, "file.removed", { fileId });
  await saveRoom(room);
  return NextResponse.json({ deleted: fileId });
}
