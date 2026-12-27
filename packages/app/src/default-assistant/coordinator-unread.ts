import { create } from "zustand";
import type { Pin } from "./coordinator-pin";

type Room = Pick<Pin, "serverId" | "agentId">;
const keyOf = (room: Room) => JSON.stringify([room.serverId, room.agentId]);
interface Replies {
  active: string;
  seen: string[];
  count: number;
}
interface Inbox {
  shared: Pin | null;
  rooms: Record<string, Replies>;
}
export const useCoordinatorInbox = create<Inbox>(() => ({ shared: null, rooms: {} }));
export function unreadCount(state: Inbox, room: Room | null | undefined) {
  return room ? (state.rooms[keyOf(room)]?.count ?? 0) : 0;
}
// Store identities only. The anchor stays stable across model changes.
export function noteReply(room: Room, active: string, turn: string) {
  const key = keyOf(room);
  const token = JSON.stringify([active, turn]);
  const { rooms } = useCoordinatorInbox.getState();
  const old = rooms[key];
  if (old?.seen.includes(token)) return false;
  const seen = [...(old?.seen ?? []).slice(-127), token];
  useCoordinatorInbox.setState({
    rooms: { ...rooms, [key]: { active, seen, count: (old?.count ?? 0) + 1 } },
  });
  return true;
}
export function markCoordinatorRead(serverId: string, focused: string, anchor?: string) {
  const { rooms } = useCoordinatorInbox.getState();
  const next = { ...rooms };
  let changed = false;
  for (const [key, room] of Object.entries(rooms)) {
    const [server, id] = JSON.parse(key);
    if (
      server === serverId &&
      room.count &&
      (id === focused || room.active === focused || id === anchor)
    ) {
      next[key] = { ...room, count: 0 };
      changed = true;
    }
  }
  if (changed) useCoordinatorInbox.setState({ rooms: next });
}
