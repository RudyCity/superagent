import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

/**
 * The Vision panel must show when the idle daemon sleeps, so a cached model
 * that is no longer resident is not mistaken for a broken one.
 */

const extensionDir = path.join(process.cwd(), "chrome-extension");
const read = (name: string) => fs.readFileSync(path.join(extensionDir, name), "utf8");

interface VisionIdleModule {
  duration: (seconds: unknown) => string;
  policyText: (payload: unknown) => string;
}

function loadIdleModule(): VisionIdleModule {
  const sandbox: { SidepanelVisionIdle?: VisionIdleModule } = {};
  new Function("window", read("sidepanel-vision-idle.js"))(sandbox);
  if (!sandbox.SidepanelVisionIdle) {
    throw new Error("sidepanel-vision-idle.js did not expose window.SidepanelVisionIdle");
  }
  return sandbox.SidepanelVisionIdle;
}

describe("sidepanel vision idle policy copy", () => {
  const idle = loadIdleModule();

  it("formats idle windows without inventing a value", () => {
    expect(idle.duration(45)).toBe("45s");
    expect(idle.duration(300)).toBe("5m");
    expect(idle.duration(1800)).toBe("30m");
    expect(idle.duration(5400)).toBe("2h");
    expect(idle.duration(0)).toBe("never");
    expect(idle.duration(-5)).toBe("never");
    expect(idle.duration(undefined)).toBe("never");
    expect(idle.duration("300")).toBe("never");
  });

  it("says the model is asleep and how it wakes", () => {
    const text = idle.policyText({
      weightsReady: true,
      daemonHealthy: true,
      daemonAsleep: true,
      idleUnloadSeconds: 300,
      idleExitSeconds: 1800,
    });
    expect(text).toContain("Sleeping now");
    expect(text).toContain("the next detection reloads it");
  });

  it("shows both idle stages for a running unowned daemon", () => {
    const text = idle.policyText({
      weightsReady: true,
      daemonHealthy: true,
      daemonAsleep: false,
      daemonManaged: false,
      idleUnloadSeconds: 300,
      idleExitSeconds: 1800,
    });
    expect(text).toContain("unloads the model after 5m idle");
    expect(text).toContain("exits after 30m idle");
    expect(text).toContain("the next detection wakes it");
  });

  it("keeps a managed daemon running instead of promising an exit", () => {
    const text = idle.policyText({
      weightsReady: true,
      daemonHealthy: true,
      daemonAsleep: false,
      daemonManaged: true,
      idleUnloadSeconds: 300,
      idleExitSeconds: 1800,
    });
    expect(text).toContain("managed daemon never exits");
    expect(text).not.toContain("exits after");
  });

  it("explains a stopped daemon and points managed owners at the service lifecycle", () => {
    const unowned = idle.policyText({
      weightsReady: true,
      daemonHealthy: false,
      daemonAsleep: false,
      daemonManaged: false,
      idleUnloadSeconds: 300,
      idleExitSeconds: 1800,
    });
    expect(unowned).toContain("exits after 30m idle");
    expect(unowned).toContain("the next detection starts it again");

    const managed = idle.policyText({
      weightsReady: true,
      daemonHealthy: false,
      daemonManaged: true,
    });
    expect(managed).toContain("managed Vision service");
  });

  it("stays silent until the weights exist", () => {
    expect(idle.policyText(null)).toBe("");
    expect(idle.policyText(undefined)).toBe("");
    expect(idle.policyText({ weightsReady: false, daemonHealthy: true })).toBe("");
  });
});

describe("sidepanel vision idle wiring", () => {
  it("adds the idle line to the Vision model panel", () => {
    const html = read("sidepanel.html");
    expect(html).toContain('id="vision-idle-policy"');
    expect(html.indexOf('src="sidepanel-vision-idle.js"'))
      .toBeLessThan(html.indexOf('src="sidepanel-vision.js"'));
  });

  it("renders the policy payload and the asleep state", () => {
    const vision = read("sidepanel-vision.js");
    expect(vision).toContain("SidepanelVisionIdle");
    expect(vision).toContain('byId("vision-idle-policy")');
    expect(vision).toContain("daemon asleep (wakes on next detection)");
    expect(read("sidepanel.src.css")).toContain(".vision-idle-note");
  });
});
