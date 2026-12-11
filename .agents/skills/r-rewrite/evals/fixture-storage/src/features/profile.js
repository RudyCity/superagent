import { save, load } from "../persistence/store.js";

export function saveProfile(user) {
  return save(`user:${user.id}`, user);
}

export function loadProfile(id) {
  return load(`user:${id}`);
}
