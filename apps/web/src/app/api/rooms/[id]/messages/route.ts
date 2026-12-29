import { NextRequest, NextResponse } from "next/server";
import { generateId, getSessionFromRequest, isSameOrigin } from "@/lib/security";
import { appendRoomEvent, getRoom, saveRoom } from "@/lib/store";
import type { RoomMessage } from "@/lib/types";

const MAX_MESSAGE_LENGTH = 2000;
const MAX_MESSAGES_PER_ROOM = 200;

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
  if (!room || room.closed) {
    return NextResponse.json({ error: "Room not found or expired" }, { status: 404 });
  }
  const me = room.participants[session.participantId];
  if (!me) {
    return NextResponse.json({ error: "Participant not in room" }, { status: 403 });
  }

  let body: { text?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (text.length === 0) {
    return NextResponse.json({ error: "Message cannot be empty" }, { status: 400 });
  }
  if (text.length > MAX_MESSAGE_LENGTH) {
    return NextResponse.json(
      { error: `Message exceeds ${MAX_MESSAGE_LENGTH} characters` },
      { status: 400 },
    );
  }

  const msg: RoomMessage = {
    id: generateId("m"),
    senderId: me.id,
    senderName: me.name,
    text,
    createdAt: new Date().toISOString(),
  };

  if (!room.messages) room.messages = [];
  room.messages.push(msg);
  if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
    room.messages = room.messages.slice(-MAX_MESSAGES_PER_ROOM);
  }

  appendRoomEvent(room, "message.sent", { message: msg });
  await saveRoom(room);

  return NextResponse.json({ message: msg }, { status: 201 });
}
