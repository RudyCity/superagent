import { save, load } from "../cache/store.js";

const SESSION_TTL = 24 * 60 * 60 * 1000; // 1 day

export function saveSession(id, session) {
  return save(`user:${id}`, session, SESSION_TTL);
}

export function loadSession(id) {
  return load(`user:${id}`);
}
