import { save, load } from "../sync/store.js";

export async function saveSettings(id, settings) {
  return save(`user:${id}`, settings);
}

export async function loadSettings(id) {
  return load(`user:${id}`);
}
