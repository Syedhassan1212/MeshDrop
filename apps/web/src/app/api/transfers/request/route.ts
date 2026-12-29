import { NextRequest, NextResponse } from "next/server";
import { generateId, getSessionFromRequest, isSameOrigin } from "@/lib/security";
import { appendRoomEvent, getRoom, saveRoom } from "@/lib/store";
import type { TransferRequestRecord } from "@/lib/types";

export async function POST(req: NextRequest) {
  if (!isSameOrigin(req)) {
    return NextResponse.json({ error: "Cross-origin request rejected" }, { status: 403 });
  }
  const session = getSessionFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { fileId?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  if (typeof body.fileId !== "string") {
    return NextResponse.json({ error: "fileId is required" }, { status: 400 });
  }

  const room = await getRoom(session.roomId);
  if (!room || room.closed) {
    return NextResponse.json({ error: "Room not found" }, { status: 404 });
  }
  const receiver = room.participants[session.participantId];
  if (!receiver) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  const file = room.files[body.fileId];
  if (!file || !file.available) {
    return NextResponse.json({ error: "File is not available" }, { status: 404 });
  }
  if (file.ownerId === receiver.id) {
    return NextResponse.json({ error: "You already own this file" }, { status: 400 });
  }

  const now = new Date().toISOString();
  const transfer: TransferRequestRecord = {
    id: generateId("tr"),
    roomId: room.id,
    fileId: file.id,
    fileName: file.name,
    fileSize: file.size,
    fileSha256: file.sha256,
    senderId: file.ownerId,
    senderName: file.ownerName,
    receiverId: receiver.id,
    receiverName: receiver.name,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  };

  room.transfers[transfer.id] = transfer;
  appendRoomEvent(room, "transfer.requested", { transfer }, file.ownerId);
  await saveRoom(room);

  return NextResponse.json({ transfer }, { status: 201 });
}
