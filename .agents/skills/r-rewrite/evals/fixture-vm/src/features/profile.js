import { put, get } from "../client/client.js";
import { isNonEmptyString } from "../lib/validate.js";

export async function saveProfile(user) {
  if (!isNonEmptyString(user?.id)) throw new TypeError("profile.id required");
  return put(`user:${user.id}`, user);
}

export async function loadProfile(id) {
  return get(`user:${id}`);
}
