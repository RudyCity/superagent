import { save, load } from "../sync/store.js";

export function saveSettings(id, settings) {
  return save(`user:${id}`, settings);
}

export function loadSettings(id) {
  return load(`user:${id}`);
}
