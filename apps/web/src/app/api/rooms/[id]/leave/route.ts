import { NextRequest, NextResponse } from "next/server";
import { getSessionCookieName, getSessionFromRequest, isSameOrigin } from "@/lib/security";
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
  if (!session || session.roomId !== id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const room = await getRoom(id);
  if (!room) {
    return NextResponse.json({ ok: true });
  }

  delete room.participants[session.participantId];
  for (const [fileId, file] of Object.entries(room.files)) {
    if (file.ownerId === session.participantId) {
      delete room.files[fileId];
      appendRoomEvent(room, "file.removed", { fileId });
    }
  }
  appendRoomEvent(room, "participant.left", { participantId: session.participantId });
  await saveRoom(room);

  const res = NextResponse.json({ ok: true });
  res.cookies.delete(getSessionCookieName());
  return res;
}
