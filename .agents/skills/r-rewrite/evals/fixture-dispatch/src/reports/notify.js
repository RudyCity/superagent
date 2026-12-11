// Legacy reports notifier — async, channel-aware, THROWS on failure.
// Divergence #2: sms when user.channel==="sms"; failure propagates as exception.
export async function sendReport(user, message) {
  const viaSms = user.channel === "sms";
  const to = viaSms ? user.phone : user.email;
  const body = `REPORT: ${message} -> ${to}`;
  if (user.fail) {
    throw new Error("smtp down");
  }
  return { caller: "reports", ok: true, channel: viaSms ? "sms" : "email", to, body };
}
