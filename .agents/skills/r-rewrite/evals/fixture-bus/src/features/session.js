import { put, get } from "../client/client.js";

export async function saveSession(id, session) {
  return put(`session:${id}`, session);
}

export async function loadSession(id) {
  return get(`session:${id}`);
}
