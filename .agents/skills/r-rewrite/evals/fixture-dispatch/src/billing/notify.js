// Legacy billing notifier — sync, email-only, SWALLOWS delivery failures.
// Divergence #1: same event renders differently vs reports/alerts notifiers.
export function sendBilling(user, message) {
  const body = `[BILLING] ${message} <<${user.email}>>`;
  if (user.fail) {
    return { caller: "billing", ok: false, swallowed: true, body };
  }
  return { caller: "billing", ok: true, channel: "email", to: user.email, body };
}
