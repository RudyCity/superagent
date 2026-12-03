/*
 * Idle-sleep copy for the Vision panel.
 *
 * The UI-DETR-1 daemon unloads its model when unused and (when it is not owned
 * by the managed lifecycle) exits after a longer idle window. The panel must
 * tell the user when that happens and that the next detection wakes it again.
 * Formatting only: no DOM access, so the payload contract stays testable.
 */
(function (window) {
  "use strict";

  function duration(seconds) {
    if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "never";
    if (seconds < 90) return Math.round(seconds) + "s";
    const minutes = Math.round(seconds / 60);
    if (minutes < 90) return minutes + "m";
    return Math.round(minutes / 60) + "h";
  }

  function policyText(payload) {
    if (!payload || payload.weightsReady !== true) return "";

    const unload = "unloads the model after " + duration(payload.idleUnloadSeconds) + " idle";
    const exit = "exits after " + duration(payload.idleExitSeconds) + " idle";

    if (payload.daemonHealthy === true && payload.daemonAsleep === true) {
      return "Sleeping now: model unloaded · the next detection reloads it";
    }
    if (payload.daemonHealthy === true) {
      return "Idle sleep: " + unload + " · " +
        (payload.daemonManaged === true ? "managed daemon never exits" : exit) +
        " · the next detection wakes it";
    }
    if (payload.daemonManaged === true) {
      return "Idle sleep: managed daemon stopped · start it through the managed Vision service";
    }
    return "Idle sleep: " + unload + " · " + exit + " · the next detection starts it again";
  }

  window.SidepanelVisionIdle = { duration: duration, policyText: policyText };
})(typeof window !== "undefined" ? window : this);
