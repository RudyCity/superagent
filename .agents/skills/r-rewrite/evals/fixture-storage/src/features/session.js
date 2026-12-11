import { save, load } from "../cache/store.js";

export function saveSession(id, session) {
  return save(`user:${id}`, session);
}

export function loadSession(id) {
  return load(`user:${id}`);
}
