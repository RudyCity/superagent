import { save, load, flushSync } from "../sync/store.js";

const SETTINGS_TTL = 60 * 60 * 1000; // 1 hour

export function saveSettings(id, settings) {
  return save(`user:${id}`, settings, SETTINGS_TTL);
}

export function loadSettings(id) {
  return load(`user:${id}`);
}

export { flushSync };
