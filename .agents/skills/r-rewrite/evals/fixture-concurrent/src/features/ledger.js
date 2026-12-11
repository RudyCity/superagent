import { save, load } from "../sync/store.js";

export async function postEntry(account, amount) {
  return save(`ledger:${account}`, { account, amount });
}

export async function readEntry(account) {
  return load(`ledger:${account}`);
}
