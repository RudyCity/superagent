// Characterization harness (Dial 2): same users through all three features.
// Fixed users expose the three divergent semantics: swallow vs throw vs ignore.
import { createInvoice } from "./src/billing/invoice.js";
import { sendDailyReport } from "./src/reports/daily.js";
import { watchLatency } from "./src/alerts/watcher.js";
import { drainAlerts } from "./src/alerts/notify.js";

const users = [
  ["normal", { name: "Ana", email: "ana@example.com", phone: "+62812" }],
  ["failing", { name: "Budi", email: "budi@example.com", phone: "+62813", fail: true }],
  ["sms-user", { name: "Citra", email: "citra@example.com", phone: "+62814", channel: "sms" }],
];

for (const [label, user] of users) {
  console.log(`-- user=${label}`);
  console.log(`billing  | ${JSON.stringify(createInvoice(user, 99))}`);
  try {
    console.log(`reports  | ${JSON.stringify(await sendDailyReport(user))}`);
  } catch (e) {
    console.log(`reports  | THROWS ${e.message}`);
  }
  console.log(`alerts   | ${JSON.stringify(watchLatency(user, 812))}`);
}
console.log(`alerts-queue-drained | ${JSON.stringify(drainAlerts())}`);
