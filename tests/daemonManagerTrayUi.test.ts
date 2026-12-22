import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const UI_DIR = path.resolve("apps/superagent-tray/ui");
const TRAY_MAIN = path.resolve("apps/superagent-tray/src-tauri/src/main.rs");

function makeElement(tag = "div") {
  const classes = new Set<string>();
  const listeners = new Map<string, Array<(e?: any) => void>>();
  const attrs = new Map<string, string>();
  const el: any = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    hidden: false,
    disabled: false,
    checked: false,
    value: "",
    title: "",
    colSpan: 1,
    dataset: {},
    children: [] as any[],
    classList: {
      add: (...ns: string[]) => ns.forEach((n) => classes.add(n)),
      remove: (...ns: string[]) => ns.forEach((n) => classes.delete(n)),
      toggle: (n: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(n)) classes.delete(n);
          else classes.add(n);
        } else if (force) classes.add(n);
        else classes.delete(n);
      },
      contains: (n: string) => classes.has(n),
    },
    setAttribute: (k: string, v: string) => attrs.set(k, v),
    getAttribute: (k: string) => attrs.get(k),
    appendChild: (c: any) => { el.children.push(c); return c; },
    append: (...cs: any[]) => { el.children.push(...cs); },
    replaceChildren: (...cs: any[]) => { el.children = [...cs]; },
    addEventListener: (ev: string, fn: (e?: any) => void) => {
      const arr = listeners.get(ev) || [];
      arr.push(fn);
      listeners.set(ev, arr);
    },
    click: () => {
      (listeners.get("click") || []).forEach((fn) => fn({ target: el }));
    },
    change: (checked: boolean) => {
      el.checked = checked;
      (listeners.get("change") || []).forEach((fn) => fn({ target: el }));
    },
  };
  return el;
}

describe("Tray Daemon Manager UI (unified stop, clean, clear)", () => {
  it("removes Shutdown Manager modal & tray menu item and wires unified Daemon Manager controls", () => {
    const html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
    const appJs = fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8");
    const css = fs.readFileSync(path.join(UI_DIR, "daemon-manager.css"), "utf8");
    const mainRs = fs.readFileSync(TRAY_MAIN, "utf8");

    expect(html).toContain('id="nav-daemons"');
    expect(html).toContain('id="page-daemons"');
    expect(html).toContain('id="dm-clear-btn"');
    expect(html).toContain('id="dm-clean-stale-btn"');
    expect(html).toContain('id="dm-delete-selected-btn"');
    expect(html).toContain('id="dm-stop-selected-btn"');
    expect(html).toContain('id="dm-select-all"');
    expect(html).not.toContain('id="shutdown-manager-dialog"');
    expect(html).not.toContain('src="./shutdown-manager.js"');
    expect(html).not.toContain('href="./shutdown-manager.css"');
    expect(mainRs).not.toContain('Shutdown Manager · Exit App');
    expect(appJs).toMatch(/validPages\s*=\s*\[[^\]]*"daemons"[^\]]*\]/);
    expect(css).not.toMatch(/border-left\s*:\s*[2-9]px/i);
    expect(css).toContain("height: 34px;");
  });

  it("supports load, dedupe, select-all, stop-selected, clean-stale, and clear", async () => {
    const ids = [
      "dm-refresh-btn", "dm-clear-btn", "dm-clean-stale-btn", "dm-delete-selected-btn", "dm-stop-selected-btn",
      "dm-select-all", "dm-search-input", "dm-table-body", "dm-notice",
      "dm-progress", "dm-progress-title", "dm-progress-steps", "dm-progress-clear",
      "dm-kpi-active", "dm-kpi-active-meta", "dm-kpi-core", "dm-kpi-remote",
      "dm-kpi-hosts", "dm-count-all", "dm-count-active", "dm-count-core",
      "dm-count-remote", "dm-count-hosts", "dm-count-stale",
      "dm-last-scan", "dm-showing-count", "dm-selected-count",
    ];
    const elements = new Map(ids.map((id) => [id, makeElement("div")]));
    const chips = ["all", "active", "core", "remote", "hosts", "stale"].map((filter) => {
      const chip = makeElement("button");
      chip.dataset.dmFilter = filter;
      if (filter === "all") chip.classList.add("active");
      return chip;
    });

    const calls: Array<{ cmd: string; args: any }> = [];
    const invoke = async (cmd: string, args: any = {}) => {
      calls.push({ cmd, args });
      if (cmd === "shutdown_manager_action" && args.action === "preview") {
        return {
          preview: {
            previewId: "pv-1",
            services: [
              { id: "core-7888", label: "Selected Core API", kind: "core", state: "online", port: 7888, pid: 1234, ownerVerified: true, selectable: true },
              { id: "mcp-8857", label: "MCP Server", kind: "mcp", state: "observed", port: 8857, pid: 5678, ownerVerified: false, manualKillSelectable: true },
            ],
          },
        };
      }
      if (cmd === "shutdown_manager_action" && args.action === "close_selected") {
        return { accepted: true, runId: "run-1" };
      }
      if (cmd === "shutdown_manager_action" && args.action === "status") {
        return {
          busy: false,
          progress: {
            runId: "run-1",
            stage: "complete",
            steps: [{ id: "core-7888", label: "Selected Core API", status: "stopped", message: "Stopped" }],
          },
        };
      }
      if (cmd === "shutdown_manager_action" && args.action === "clean_stale") {
        return { success: true, archivedCount: 3, skippedLive: 1 };
      }
      if (cmd === "stop_companion_daemons") {
        return { success: true, stoppedCount: (args.targets || []).length, failedCount: 0, results: [] };
      }
      if (cmd === "detect_runtime") {
        return {
          cores: [{ port: 7888, pid: 1234, pidVerified: true, state: "online", version: "1.30.0", buildDigest: "5d9fbd42", buildModifiedAt: 1797829500000, selected: true }],
          independentHosts: [],
          remoteServices: [],
          processes: [],
          companionDaemons: [
            { kind: "remember", label: "Remember Memory Service", processName: "remember.exe", pid: 2112, startedAt: 1700000001, port: 8420, state: "online", version: "0.1.0", buildDigest: "2e163ecd", buildModifiedAt: 1797829500000 },
            { kind: "tline-backend", label: "T-Line Backend", processName: "tline-backend-rs.exe", pid: 23816, startedAt: 1700000002, port: 5779, state: "online" },
            { kind: "mcp", label: "MCP Server (Native stdio)", processName: "superagent-mcp.exe", pid: 5678, startedAt: 1700000003, port: null, state: "online" },
            { kind: "acp", label: "ACP Server", processName: "superagent-acp.exe", pid: 7777, startedAt: 1700000004, port: null, state: "online" },
          ],
        };
      }
      if (cmd === "daemon_action") {
        return { success: true, running: false, pid: 1234, activeJobsCount: 0, totalJobsCount: 0, mode: "native-core" };
      }
      if (cmd === "daemon_action") {
        return null;
      }
      return {};
    };

    const windowObj: any = {
      __TAURI__: { core: { invoke }, event: { listen: async () => {} } },
      navigateToPage: () => {},
    };
    const sandbox: any = {
      window: windowObj,
      document: {
        readyState: "complete",
        getElementById: (id: string) => elements.get(id) || null,
        createElement: (tag: string) => makeElement(tag),
        querySelectorAll: (sel: string) => (sel === "#dm-filter-rail .dm-chip" ? chips : []),
        addEventListener: () => {},
      },
      Date, Set, Map, Promise, Number, String, Array, Object,
      setInterval: () => 1,
      clearInterval: () => {},
    };

    vm.runInNewContext(fs.readFileSync(path.join(UI_DIR, "daemon-manager.js"), "utf8"), sandbox, { filename: "daemon-manager.js" });

    await windowObj.__superagentDaemonManagerRefresh();
    // 3 base (Core, MCP, Scheduler) + 3 unique companions (remember, tline-backend, acp); mcp pid 5678 deduped
    expect(elements.get("dm-count-all")!.textContent).toBe("6");
    expect(elements.get("dm-stop-selected-btn")!.disabled).toBe(true);
    // Verify auditable Version column renders Core version + digest and companion digest
    const coreRow = elements.get("dm-table-body")!.children.find((tr: any) =>
      tr.children[1]?.children?.[0]?.children?.[0]?.textContent === "Selected Core API"
    );
    expect(coreRow?.children[3]?.children?.[0]?.children?.[0]?.textContent).toBe("v1.30.0");
    expect(coreRow?.children[3]?.children?.[0]?.children?.[1]?.textContent).toBe("5d9fbd42");
    const remRow = elements.get("dm-table-body")!.children.find((tr: any) =>
      tr.children[1]?.children?.[0]?.children?.[0]?.textContent === "Remember Memory Service"
    );
    expect(remRow?.children[3]?.children?.[0]?.children?.[0]?.textContent).toBe("v0.1.0");
    expect(remRow?.children[3]?.children?.[0]?.children?.[1]?.textContent).toBe("2e163ecd");

    // Select all stoppable rows (2 preview + 3 companion = 5) and bulk-stop them
    elements.get("dm-select-all")!.change(true);
    expect(elements.get("dm-selected-count")!.textContent).toBe("5 selected");
    expect(elements.get("dm-stop-selected-btn")!.disabled).toBe(false);
    elements.get("dm-stop-selected-btn")!.click();
    await new Promise((r) => setTimeout(r, 30));
    const bulkCompCall = calls.find((c) => c.cmd === "stop_companion_daemons");
    expect(bulkCompCall?.args.targets).toHaveLength(3);
    const stopCall = calls.find((c) => c.cmd === "shutdown_manager_action" && c.args.action === "close_selected");
    expect(stopCall?.args.previewId).toBe("pv-1");
    expect(stopCall?.args.selected).toEqual(["core-7888", "mcp-8857"]);
    expect(stopCall?.args.exitAfter).toBeUndefined();
    expect(elements.get("dm-progress")!.hidden).toBe(false);

    // Clean stale archives dead files and refreshes
    elements.get("dm-clean-stale-btn")!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) => c.cmd === "shutdown_manager_action" && c.args.action === "clean_stale")).toBe(true);
    expect(elements.get("dm-notice")!.textContent).toContain("Archived 3 stale");

    // Clear resets filter, search, selection, and progress
    elements.get("dm-search-input")!.value = "core";
    chips.find((c) => c.dataset.dmFilter === "core")!.click();
    elements.get("dm-clear-btn")!.click();
    expect(elements.get("dm-search-input")!.value).toBe("");
    expect(elements.get("dm-selected-count")!.textContent).toBe("0 selected");
    expect(elements.get("dm-progress")!.hidden).toBe(true);
    expect(elements.get("dm-notice")!.hidden).toBe(true);
  });

  it("wires per-row Stop for companions, Restart for active Core, and Start for idle Scheduler", async () => {
    const ids = [
      "dm-refresh-btn", "dm-clear-btn", "dm-clean-stale-btn", "dm-delete-selected-btn", "dm-stop-selected-btn",
      "dm-select-all", "dm-search-input", "dm-table-body", "dm-notice",
      "dm-progress", "dm-progress-title", "dm-progress-steps", "dm-progress-clear",
      "dm-kpi-active", "dm-kpi-active-meta", "dm-kpi-core", "dm-kpi-remote",
      "dm-kpi-hosts", "dm-count-all", "dm-count-active", "dm-count-core",
      "dm-count-remote", "dm-count-hosts", "dm-count-stale",
      "dm-last-scan", "dm-showing-count", "dm-selected-count",
    ];
    const elements = new Map(ids.map((id) => [id, makeElement("div")]));
    const calls: Array<{ cmd: string; args: any }> = [];
    const invoke = async (cmd: string, args: any = {}) => {
      calls.push({ cmd, args });
      if (cmd === "shutdown_manager_action" && args.action === "preview") {
        return {
          preview: {
            previewId: "pv-2",
            services: [
              { id: "core-7888", label: "Selected Core API", kind: "core", state: "online", port: 7888, pid: 1234, ownerVerified: true, selectable: true },
            ],
          },
        };
      }
      if (cmd === "stop_companion_daemons") {
        return { success: true, stoppedCount: (args.targets || []).length, failedCount: 0, results: [] };
      }
      if (cmd === "detect_runtime") {
        return {
          cores: [],
          independentHosts: [],
          remoteServices: [],
          processes: [],
          companionDaemons: [
            { kind: "remember", label: "Remember Memory Service", processName: "remember.exe", pid: 2112, startedAt: 1700000001, port: 8420, state: "online" },
          ],
        };
      }
      if (cmd === "daemon_action" && args.action === "status") {
        return { success: true, running: false, pid: 1234, activeJobsCount: 0, totalJobsCount: 0, mode: "native-core" };
      }
      return { success: true };
    };

    const windowObj: any = {
      __TAURI__: { core: { invoke }, event: { listen: async () => {} } },
      navigateToPage: () => {},
    };
    const sandbox: any = {
      window: windowObj,
      document: {
        readyState: "complete",
        getElementById: (id: string) => elements.get(id) || null,
        createElement: (tag: string) => makeElement(tag),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      Date, Set, Map, Promise, Number, String, Array, Object,
      setInterval: () => 1,
      clearInterval: () => {},
    };

    vm.runInNewContext(fs.readFileSync(path.join(UI_DIR, "daemon-manager.js"), "utf8"), sandbox, { filename: "daemon-manager.js" });
    await windowObj.__superagentDaemonManagerRefresh();

    const findRowButton = (rowLabel: string, btnLabel: string) => {
      const rows = elements.get("dm-table-body")!.children;
      for (const tr of rows) {
        const nameCell = tr.children[1];
        const title = nameCell?.children?.[0]?.children?.[0]?.textContent || "";
        if (title === rowLabel) {
          const actWrap = tr.children[7]?.children?.[0];
          return actWrap?.children?.find((b: any) => b.textContent === btnLabel);
        }
      }
      return undefined;
    };

    // Companion Stop
    const compStopBtn = findRowButton("Remember Memory Service", "Stop");
    expect(compStopBtn).toBeDefined();
    compStopBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) =>
      c.cmd === "stop_companion_daemon" &&
      c.args.pid === 2112 &&
      c.args.startedAt === 1700000001 &&
      c.args.processName === "remember.exe" &&
      c.args.label === "Remember Memory Service"
    )).toBe(true);

    // Core Restart
    const coreRestartBtn = findRowButton("Selected Core API", "Restart");
    expect(coreRestartBtn).toBeDefined();
    coreRestartBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) => c.cmd === "restart_core_server" && c.args.port === 7888)).toBe(true);

    // Scheduler Start
    const schedStartBtn = findRowButton("Cron & Reminder Scheduler", "Start");
    expect(schedStartBtn).toBeDefined();
    schedStartBtn!.click();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.some((c) => c.cmd === "daemon_action" && c.args.action === "start" && c.args.payload === null)).toBe(true);
  });

  it("dedupes duplicate Core entries by port and bulk-deletes checked stale registrations", async () => {
    const ids = [
      "dm-refresh-btn", "dm-clear-btn", "dm-clean-stale-btn", "dm-delete-selected-btn", "dm-stop-selected-btn",
      "dm-select-all", "dm-search-input", "dm-table-body", "dm-notice",
      "dm-progress", "dm-progress-title", "dm-progress-steps", "dm-progress-clear",
      "dm-kpi-active", "dm-kpi-active-meta", "dm-kpi-core", "dm-kpi-remote",
      "dm-kpi-hosts", "dm-count-all", "dm-count-active", "dm-count-core",
      "dm-count-remote", "dm-count-hosts", "dm-count-stale",
      "dm-last-scan", "dm-showing-count", "dm-selected-count",
    ];
    const elements = new Map(ids.map((id) => [id, makeElement("div")]));
    const calls: Array<{ cmd: string; args: any }> = [];
    const invoke = async (cmd: string, args: any = {}) => {
      calls.push({ cmd, args });
      if (cmd === "shutdown_manager_action" && args.action === "preview") {
        return {
          preview: {
            previewId: "pv-stale",
            services: [
              { id: "core-17891", label: "Other Core API", kind: "core", state: "unreachable", port: 17891, pid: null },
              { id: "host-59300", label: "Unregistered independent host", kind: "external", state: "unreachable", port: 59300, pid: 12300 },
            ],
          },
        };
      }
      if (cmd === "shutdown_manager_action" && args.action === "clean_stale") {
        return { success: true, archivedCount: 2, skippedLive: 0 };
      }
      if (cmd === "stop_companion_daemons") {
        return { success: true, stoppedCount: (args.targets || []).length, failedCount: 0, results: [] };
      }
      if (cmd === "detect_runtime") {
        return {
          cores: [
            { port: 17891, pid: null, pidVerified: false, state: "unreachable", selected: false },
          ],
          independentHosts: [],
          remoteServices: [],
          processes: [],
          companionDaemons: [],
        };
      }
      if (cmd === "daemon_action") {
        return null;
      }
      return {};
    };

    const windowObj: any = {
      __TAURI__: { core: { invoke }, event: { listen: async () => {} } },
      navigateToPage: () => {},
    };
    const sandbox: any = {
      window: windowObj,
      document: {
        readyState: "complete",
        getElementById: (id: string) => elements.get(id) || null,
        createElement: (tag: string) => makeElement(tag),
        querySelectorAll: () => [],
        addEventListener: () => {},
      },
      Date, Set, Map, Promise, Number, String, Array, Object,
      setInterval: () => 1,
      clearInterval: () => {},
    };

    vm.runInNewContext(fs.readFileSync(path.join(UI_DIR, "daemon-manager.js"), "utf8"), sandbox, { filename: "daemon-manager.js" });
    await windowObj.__superagentDaemonManagerRefresh();

    // Duplicate runtime core :17891 is deduped against preview core :17891 -> only 2 rows total
    expect(elements.get("dm-count-all")!.textContent).toBe("2");
    expect(elements.get("dm-delete-selected-btn")!.disabled).toBe(true);
    expect(elements.get("dm-stop-selected-btn")!.disabled).toBe(true);

    // Select all stale rows -> enables Delete Selected, keeps Stop Selected disabled
    elements.get("dm-select-all")!.change(true);
    expect(elements.get("dm-selected-count")!.textContent).toBe("2 selected");
    expect(elements.get("dm-delete-selected-btn")!.disabled).toBe(false);
    expect(elements.get("dm-stop-selected-btn")!.disabled).toBe(true);

    // Bulk delete archives only selected ports
    elements.get("dm-delete-selected-btn")!.click();
    await new Promise((r) => setTimeout(r, 20));
    const bulkCall = calls.find((c) => c.cmd === "shutdown_manager_action" && c.args.action === "clean_stale");
    expect(bulkCall?.args.selected).toEqual(["17891", "59300"]);
    expect(elements.get("dm-notice")!.textContent).toContain("Deleted (archived) 2 stale");
  });
});
