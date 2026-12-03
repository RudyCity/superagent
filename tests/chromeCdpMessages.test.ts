import { describe, it, expect } from "vitest";
import { CDP_PORT_CLOSED_MSG as fromCdp } from "../src/core/tools/chromeCdpTools.js";
import { CDP_PORT_CLOSED_MSG as fromVision } from "../src/core/tools/chromeVisionTools.js";
import { CDP_PORT_CLOSED_MSG } from "../src/core/tools/chromeCdpMessages.js";

describe("Chrome recovery guidance", () => {
  it("is one message shared by the CDP and vision tools", () => {
    expect(fromCdp).toBe(CDP_PORT_CLOSED_MSG);
    expect(fromVision).toBe(CDP_PORT_CLOSED_MSG);
  });

  it("never tells the agent to close or kill the user's Chrome", () => {
    expect(CDP_PORT_CLOSED_MSG).not.toMatch(/close ALL Chrome/i);
    expect(CDP_PORT_CLOSED_MSG).toMatch(/Do NOT attempt to kill/i);
    expect(CDP_PORT_CLOSED_MSG).toMatch(/launch_chrome_profile/);
  });
});
