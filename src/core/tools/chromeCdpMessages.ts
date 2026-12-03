/**
 * One recovery instruction for a closed CDP port, shared by the CDP and vision
 * tools. Two divergent copies previously told the model both "close ALL Chrome
 * windows" and "never kill Chrome" for the same failure.
 */
export const CDP_PORT_CLOSED_MSG =
  "Chrome is not running with --remote-debugging-port=9222. " +
  "Launch Chrome via launch_chrome_profile(remoteDebuggingPort: 9222) " +
  "or run scripts/chrome-debug.bat, then retry. " +
  "launch_chrome_profile uses an isolated debug profile, so it starts without closing or killing " +
  "the user's running Chrome instances. " +
  "FORBIDDEN: Do NOT attempt to kill the user's running Chrome processes with taskkill or shell commands.";
