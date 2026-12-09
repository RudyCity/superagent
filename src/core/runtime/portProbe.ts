import net from "net";

/**
 * Loopback TCP probe used to decide whether a port is already owned before a
 * listener is imported or started. Shared by the REST server bootstrap and the
 * CLI's embedded-server guard so both agree on what "port in use" means.
 */
export function isPortInUse(port: number, timeoutMs = 150): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, "127.0.0.1");
  });
}
