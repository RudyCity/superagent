import { save, load } from "../persistence/store.js";

const PROFILE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days

export function saveProfile(user) {
  return save(`user:${user.id}`, user, PROFILE_TTL);
}

export function loadProfile(id) {
  return load(`user:${id}`);
}
