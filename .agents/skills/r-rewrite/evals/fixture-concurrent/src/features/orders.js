import { save, load } from "../persistence/store.js";
import { newId } from "../lib/ids.js";
import { isPositiveInt } from "../lib/validate.js";

export async function placeOrder(qty) {
  if (!isPositiveInt(qty)) throw new TypeError("qty must be positive int");
  const order = { id: newId("order"), qty };
  await save(`order:${order.id}`, order);
  return order;
}

export async function getOrder(id) {
  return load(`order:${id}`);
}
