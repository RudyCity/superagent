/**
 * providerPickerSearch.test.ts - typing filters the provider pickers, and Enter
 * selects the highlighted match rather than whatever the unfiltered list had at
 * that index. Covers the login wizard (template / configured / edit lists) and
 * the model wizard provider step.
 */
import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as reactModule from "react";
import * as inkModule from "ink";
import { useKeyboardHandler } from "../src/hooks/useKeyboardHandler.js";
import { keyboardAgentRefStub } from "./helpers/keyboardAgentRefMock.js";
import {
  PROVIDER_TEMPLATE_LABELS,
  MODEL_OVERRIDE_TEMPLATE_LABELS,
} from "../src/core/loginWizardLogic.js";

const ENTER_KEY = { upArrow: false, downArrow: false, return: true, escape: false, tab: false } as any;
const DOWN_KEY = { upArrow: false, downArrow: true, return: false, escape: false, tab: false } as any;

let inputCallbacks: any[] = [];

function press(key: any, char = "") {
  for (const cb of inputCallbacks) cb(char, { ...key });
}

describe("Provider pickers are type-to-filter", () => {
  let activeWizard: any = null;
  let wizardSelectedIndex = 0;
  let currentInput = "";
  let submitted: string[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(inkModule, "useApp").mockReturnValue({ exit: vi.fn() } as any);
    vi.spyOn(inkModule, "useInput").mockImplementation((cb: any) => {
      inputCallbacks.push(cb);
    });
    vi.spyOn(reactModule.default, "useRef").mockImplementation((val: any) => ({ current: val }));
    vi.spyOn(reactModule.default, "useCallback").mockImplementation((fn: any) => fn);
    vi.spyOn(reactModule.default, "useEffect").mockImplementation(vi.fn() as any);

    inputCallbacks = [];
    currentInput = "";
    submitted = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function mount(wizard: any, options: string[], query = "") {
    currentInput = query;
    useKeyboardHandler({
      activeWizard: wizard,
      setActiveWizard: (w: any) => { activeWizard = w; },
      setWizardOptions: vi.fn(),
      setWizardSelectedIndex: (idx: any) => {
        wizardSelectedIndex = typeof idx === "function" ? idx(wizardSelectedIndex) : idx;
      },
      wizardOptions: options,
      wizardSelectedIndex,
      setInput: (val: any) => {
        currentInput = typeof val === "function" ? val(currentInput) : val;
      },
      addLine: vi.fn(),
      agentRef: { current: { isMultiAgent: true, ...keyboardAgentRefStub() } },
      focusedResponseIndex: null,
      focusMode: "input",
      scrollOffset: 0,
      focusedResponseOffset: 0,
      handleWizardSubmit: (val: string) => { submitted.push(val); },
      input: query,
      isPasted: false,
      pastePrefixLength: 0,
      pasteSuffixLength: 0,
    } as any);
  }

  describe("login wizard", () => {
    it("filters the provider template list and resolves the highlighted provider on Enter", () => {
      wizardSelectedIndex = 0;
      mount({ type: "login", step: 2, data: {} }, [...PROVIDER_TEMPLATE_LABELS], "chatgpt");

      press(ENTER_KEY);

      expect(activeWizard).toEqual({ type: "login", step: 3, data: { provider: "chatgpt" } });
      expect(currentInput).toBe("");
    });

    it("submits the 1-based index from the FULL provider list, not the filtered position", () => {
      wizardSelectedIndex = 0;
      const options = ["1. Alpha [openai]", "2. Beta [deepseek]", "3. Gamma [groq]"];
      mount({ type: "login", step: 6, data: {} }, options, "gamma");

      press(ENTER_KEY);

      // "Gamma" is first (index 0) in the filtered view but third in the full list.
      expect(submitted).toEqual(["3"]);
      expect(currentInput).toBe("");
    });

    it("submits the full-list index when editing a filtered provider", () => {
      wizardSelectedIndex = 0;
      const options = ["1. Alpha [openai]", "2. Beta [deepseek]", "3. Gamma [groq]"];
      mount({ type: "login", step: 17, data: {} }, options, "beta");

      press(ENTER_KEY);

      expect(submitted).toEqual(["2"]);
    });

    it("keeps arrow navigation inside the filtered view", () => {
      wizardSelectedIndex = 2;
      const options = ["1. Alpha [openai]", "2. Beta [deepseek]", "3. Gamma [groq]"];
      // One match ("Beta"), so the stale index 2 is out of range.
      mount({ type: "login", step: 6, data: {} }, options, "beta");

      press(DOWN_KEY);

      expect(wizardSelectedIndex).toBe(0);
      expect(submitted).toEqual([]);
    });

    it("ignores Enter when the filter matches nothing", () => {
      wizardSelectedIndex = 0;
      mount({ type: "login", step: 6, data: {} }, ["1. Alpha [openai]", "2. Beta [deepseek]"], "qqqqqq");

      press(ENTER_KEY);

      expect(submitted).toEqual([]);
    });

    it("returns to the provider manager on Esc and clears the filter text", () => {
      wizardSelectedIndex = 0;
      const options = ["1. Alpha [openai]", "2. Beta [deepseek]"];
      mount({ type: "login", step: 6, data: {} }, options, "beta");

      press({ upArrow: false, downArrow: false, return: false, escape: true, tab: false } as any);

      expect(activeWizard).toEqual({ type: "login", step: 1, data: {} });
      expect(currentInput).toBe("");
      expect(submitted).toEqual([]);
    });
  });

  describe("model wizard", () => {
    it("filters the provider step and submits the highlighted template", () => {
      wizardSelectedIndex = 0;
      mount({ type: "model", step: 2, data: { tier: "single" } }, [...MODEL_OVERRIDE_TEMPLATE_LABELS], "chatgpt");

      press(ENTER_KEY);

      expect(submitted).toEqual(["24. ChatGPT (OAuth)"]);
      expect(currentInput).toBe("");
    });

    it("keeps Back reachable through the filter", () => {
      wizardSelectedIndex = 0;
      mount({ type: "model", step: 23, data: { tier: "single" } }, [...MODEL_OVERRIDE_TEMPLATE_LABELS], "back");

      press(ENTER_KEY);

      expect(submitted).toEqual(["< Back"]);
    });
  });
});
