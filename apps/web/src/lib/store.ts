import type { RoomEvent, RoomRecord } from "./types";

const MAX_EVENTS_PER_ROOM = 200;

interface MemoryGlobal {
  __meshdropRooms?: Map<string, RoomRecord>;
}

function getMemoryStore(): Map<string, RoomRecord> {
  const g = globalThis as unknown as MemoryGlobal;
  if (!g.__meshdropRooms) {
    g.__meshdropRooms = new Map<string, RoomRecord>();
  }
  return g.__meshdropRooms;
}

function hasUpstash(): boolean {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

async function upstashCommand(cmd: (string | number)[]): Promise<unknown> {
  const url = process.env.UPSTASH_REDIS_REST_URL!;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN!;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(cmd),
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`Upstash Redis error: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { result: unknown };
  return data.result;
}

function roomKey(roomId: string): string {
  return `meshdrop:room:${roomId}`;
}

export async function getRoom(roomId: string): Promise<RoomRecord | null> {
  let room: RoomRecord | null = null;

  if (hasUpstash()) {
    const raw = (await upstashCommand(["GET", roomKey(roomId)])) as string | null;
    if (raw) {
      room = JSON.parse(raw) as RoomRecord;
    }
  } else {
    room = getMemoryStore().get(roomId) ?? null;
  }

  if (!room) return null;
  if (Date.now() > new Date(room.expiresAt).getTime()) {
    await deleteRoom(roomId);
    return null;
  }
  return room;
}

export async function saveRoom(room: RoomRecord): Promise<void> {
  const ttlSec = Math.max(
    60,
    Math.ceil((new Date(room.expiresAt).getTime() - Date.now()) / 1000),
  );

  if (hasUpstash()) {
    await upstashCommand(["SET", roomKey(room.id), JSON.stringify(room), "EX", ttlSec]);
  } else {
    getMemoryStore().set(room.id, room);
  }
}

export async function deleteRoom(roomId: string): Promise<void> {
  if (hasUpstash()) {
    await upstashCommand(["DEL", roomKey(roomId)]);
  } else {
    getMemoryStore().delete(roomId);
  }
}

export function appendRoomEvent(
  room: RoomRecord,
  type: RoomEvent["type"],
  payload: Record<string, unknown>,
  targetParticipantId?: string,
): RoomEvent {
  const event: RoomEvent = {
    seq: room.nextEventSeq++,
    type,
    ts: new Date().toISOString(),
    ...(targetParticipantId ? { targetParticipantId } : {}),
    payload,
  };
  room.events.push(event);
  if (room.events.length > MAX_EVENTS_PER_ROOM) {
    room.events = room.events.slice(-MAX_EVENTS_PER_ROOM);
  }
  return event;
}

export function isDurableStoreConfigured(): boolean {
  return hasUpstash();
}
