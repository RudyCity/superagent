import { save, load } from "../cache/store.js";

export function setStock(sku, qty) {
  return save(`sku:${sku}`, { sku, qty });
}

export function getStock(sku) {
  return load(`sku:${sku}`);
}
