import { NextRequest, NextResponse } from "next/server";
import { generateId, getSessionFromRequest, isSameOrigin, sanitizeFileName } from "@/lib/security";
import { appendRoomEvent, getRoom, saveRoom } from "@/lib/store";
import type { SharedFileMeta } from "@/lib/types";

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
    return NextResponse.json({ error: "Room not found" }, { status: 404 });
  }
  if (!room.participants[session.participantId]) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return NextResponse.json({ files: Object.values(room.files) });
}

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
    return NextResponse.json({ error: "Room not found" }, { status: 404 });
  }
  const me = room.participants[session.participantId];
  if (!me) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  let body: { name?: unknown; mimeType?: unknown; size?: unknown; sha256?: unknown } = {};
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  let fileName: string;
  try {
    fileName = sanitizeFileName(body.name);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid filename" },
      { status: 400 },
    );
  }

  if (typeof body.size !== "number" || !Number.isInteger(body.size) || body.size < 0) {
    return NextResponse.json({ error: "Invalid file size" }, { status: 400 });
  }
  if (typeof body.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(body.sha256)) {
    return NextResponse.json({ error: "Invalid SHA-256 digest" }, { status: 400 });
  }

  const fileId = generateId("f");
  const meta: SharedFileMeta = {
    id: fileId,
    roomId: room.id,
    ownerId: me.id,
    ownerName: me.name,
    name: fileName,
    mimeType:
      typeof body.mimeType === "string" && body.mimeType.length <= 128
        ? body.mimeType
        : "application/octet-stream",
    size: body.size,
    sha256: body.sha256,
    available: true,
    createdAt: new Date().toISOString(),
  };

  room.files[fileId] = meta;
  appendRoomEvent(room, "file.added", { file: meta });
  await saveRoom(room);

  return NextResponse.json({ file: meta }, { status: 201 });
}
