import { describe, it, expect } from "vitest";
import {
  parseWindowsNetstatListener,
  parseLsofListener,
  parseSsListener,
  selectDrainTargets,
} from "../src/core/runtime/coreListenerProof.js";

describe("listener PID parsing", () => {
  it("finds the listening PID in netstat output", () => {
    const output = [
      "\uFEFFActive Connections",
      "  Proto  Local Address          Foreign Address        State           PID",
      "  TCP    127.0.0.1:7888         0.0.0.0:0              LISTENING       4242",
      "  TCP    127.0.0.1:7888         127.0.0.1:51100        ESTABLISHED     9999",
    ].join("\r\n");
    expect(parseWindowsNetstatListener(output, 7888)).toBe(4242);
    expect(parseWindowsNetstatListener(output, 7889)).toBeNull();
  });

  it("finds the PID in lsof -t output", () => {
    expect(parseLsofListener("4242\n")).toBe(4242);
    expect(parseLsofListener("")).toBeNull();
    expect(parseLsofListener("not-a-pid")).toBeNull();
  });

  it("finds the PID in ss output", () => {
    const output = [
      "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      'LISTEN 0      511    127.0.0.1:7888      0.0.0.0:*     users:(("node",pid=4242,fd=22))',
    ].join("\n");
    expect(parseSsListener(output, 7888)).toBe(4242);
    expect(parseSsListener(output, 7889)).toBeNull();
  });
});

describe("drain target selection", () => {
  it("signals the listener only when it is a recorded owner", () => {
    const plan = selectDrainTargets(4242, [4242, 5555]);
    expect(plan.verified).toBe(true);
    expect(plan.kill).toEqual([4242]);
    expect(plan.skipped).toEqual([5555]);
  });

  it("refuses an unrecorded listener", () => {
    const plan = selectDrainTargets(4242, [5555, 6666]);
    expect(plan.verified).toBe(false);
    expect(plan.kill).toEqual([]);
    expect(plan.skipped.sort()).toEqual([5555, 6666]);
  });

  it("kills nothing when no listener exists", () => {
    const plan = selectDrainTargets(null, [4242]);
    expect(plan.verified).toBe(true);
    expect(plan.kill).toEqual([]);
    expect(plan.skipped).toEqual([4242]);
  });
});
