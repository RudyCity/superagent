import { sendBilling } from "./notify.js";

export function createInvoice(user, amount) {
  return sendBilling(user, `Invoice #42 total ${amount}`);
}
