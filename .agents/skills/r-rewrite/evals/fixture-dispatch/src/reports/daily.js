import { sendReport } from "./notify.js";

export async function sendDailyReport(user) {
  return sendReport(user, "Daily summary ready");
}
