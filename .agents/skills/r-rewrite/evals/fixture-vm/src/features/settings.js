import { put, get } from "../client/client.js";

export async function saveSettings(id, settings) {
  return put(`settings:${id}`, settings);
}

export async function loadSettings(id) {
  return get(`settings:${id}`);
}
