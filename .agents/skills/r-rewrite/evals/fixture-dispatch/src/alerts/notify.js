// Legacy alerts notifier — queue-push, never validates, IGNORES failures.
// Divergence #3: no channel concept, no ok flag, addressee is user.name.
const queue = [];

export function fireAlert(user, message) {
  const body = `${message} @${user.name}`;
  queue.push(body);
  return { caller: "alerts", queued: true, queueSize: queue.length, body };
}

export function drainAlerts() {
  return queue.splice(0, queue.length);
}
