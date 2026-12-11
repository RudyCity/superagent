import { save, load } from "../persistence/store.js";
import { isNonEmptyString } from "../lib/validate.js";

export async function saveProfile(user) {
  if (!isNonEmptyString(user?.id)) throw new TypeError("profile.id required");
  return save(`user:${user.id}`, user);
}

export async function loadProfile(id) {
  return load(`user:${id}`);
}
