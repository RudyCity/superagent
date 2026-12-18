"use strict";

/**
 * SuperAgent Tray · boot scheduler.
 *
 * Every page module used to fetch its native data at DOMContentLoaded even when
 * its page was hidden. On a cold start that fires dozens of IPC calls (process
 * inventories, installed-app discovery, log tails) against the first paint and
 * makes the window feel unresponsive exactly when the user is trying to click.
 *
 * This helper defers a page's first hydration until the page is actually
 * visible. Visibility is observed on the page containers themselves, so it
 * works for nav links, hash routes, programmatic navigation and subtabs alike.
 */
(() => {
  const pending = new Map();
  let flushing = false;

  const pageVisible = (id) => {
    if (typeof id !== "string" || !id) return false;
    const page = document.getElementById(`page-${id}`);
    return Boolean(page) && page.hidden === false && page.classList.contains("active");
  };

  const runPending = (key) => {
    const tasks = pending.get(key);
    if (!tasks) return;
    pending.delete(key);
    for (const task of tasks) {
      try {
        task();
      } catch (error) {
        console.error("[tray-boot] deferred task failed", error);
      }
    }
  };

  const flush = () => {
    if (flushing || pending.size === 0) return;
    flushing = true;
    try {
      for (const key of Array.from(pending.keys())) {
        if (key.split("|").some(pageVisible)) runPending(key);
      }
    } finally {
      flushing = false;
    }
  };

  const onPageReady = (pages, task) => {
    if (typeof task !== "function") return;
    const list = (Array.isArray(pages) ? pages : [pages]).filter(
      (page) => typeof page === "string" && page,
    );
    if (list.length === 0) {
      task();
      return;
    }
    if (list.some(pageVisible)) {
      task();
      return;
    }
    const key = list.join("|");
    if (!pending.has(key)) pending.set(key, []);
    pending.get(key).push(task);
  };

  const afterPaint = (task) => {
    const schedule =
      typeof requestAnimationFrame === "function"
        ? (fn) => requestAnimationFrame(() => setTimeout(fn, 0))
        : (fn) => setTimeout(fn, 0);
    schedule(() => {
      try {
        task();
      } catch (error) {
        console.error("[tray-boot] post-paint task failed", error);
      }
    });
  };

  window.__trayPageVisible = pageVisible;
  window.__trayOnPageReady = onPageReady;
  window.__trayAfterPaint = afterPaint;

  /**
   * Native read-only calls are polled by several panels at once (the Overview
   * bundle, its operations strip, the notification badge). Identical reads
   * within one second share a single IPC round-trip instead of queueing one
   * per panel. Mutations are never cached.
   */
  const READ_ONLY_COMMANDS = new Set([
    "detect_runtime",
    "get_tray_version",
    "get_tray_build_number",
    "get_tray_settings",
    "get_yolo_mode",
    "get_permanent_access_registry",
    "get_desktop_input_policy",
    "get_permanent_access_audit_log",
    "get_connection_logs",
    "get_terminal_tasks",
    "get_terminal_presets",
    "get_delegate_status",
    "get_named_tunnel_health",
    "get_named_tunnel_settings",
    "get_named_tunnel_manager_status",
    "get_muse_telegram_settings",
  ]);
  const READ_CACHE_TTL_MS = 1000;
  const readCache = new Map();
  const READ_ONLY_ACTIONS = {
    daemon_action: new Set(["status", "list", "runs"]),
  };

  const isReadOnly = (command, args) => {
    if (READ_ONLY_COMMANDS.has(command)) return true;
    const actions = READ_ONLY_ACTIONS[command];
    return Boolean(actions) && typeof args?.action === "string" && actions.has(args.action);
  };

  const shareReadOnlyInvokes = () => {
    const core = window.__TAURI__?.core;
    const nativeInvoke = core?.invoke;
    if (typeof nativeInvoke !== "function" || nativeInvoke.__trayShared === true) return;
    const shared = function sharedInvoke(command, args) {
      if (!isReadOnly(command, args)) return nativeInvoke(command, args);
      // `invoke(cmd)` and `invoke(cmd, {})` are the same read; normalize so the
      // two call styles share one round-trip.
      const normalizedArgs =
        args && typeof args === "object" && Object.keys(args).length === 0 ? null : args;
      let key;
      try {
        key = command + "|" + JSON.stringify(normalizedArgs ?? null);
      } catch (_) {
        return nativeInvoke(command, args);
      }
      const now = Date.now();
      const cached = readCache.get(key);
      if (cached && now - cached.at < READ_CACHE_TTL_MS) return cached.promise;
      const promise = nativeInvoke(command, args).catch((error) => {
        readCache.delete(key);
        throw error;
      });
      readCache.set(key, { at: now, promise });
      if (readCache.size > 200) {
        for (const [staleKey, entry] of readCache) {
          if (now - entry.at >= READ_CACHE_TTL_MS) readCache.delete(staleKey);
        }
      }
      return promise;
    };
    shared.__trayShared = true;
    try {
      core.invoke = shared;
    } catch (error) {
      // A non-writable bridge means every panel keeps its own call; the page
      // gating above still applies, so this is a graceful degradation.
      console.warn("[tray-boot] shared read cache unavailable", error);
    }
  };

  try {
    shareReadOnlyInvokes();
  } catch (error) {
    console.warn("[tray-boot] invoke bridge wrapping skipped", error);
  }

  if (typeof MutationObserver === "function" && document.documentElement) {
    new MutationObserver(flush).observe(document.documentElement, {
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "class"],
    });
  }
  window.addEventListener("hashchange", flush);
  window.addEventListener("tray-page-change", flush);
  window.addEventListener("focus", flush);
})();
