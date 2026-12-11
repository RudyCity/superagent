import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

import * as reactModule from "react";
import * as inkModule from "ink";

const mocks = vi.hoisted(() => ({
  loginWithChatGPT: vi.fn(),
}));

vi.mock("../src/core/chatgptAuth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/chatgptAuth.js")>();
  return {
    ...actual,
    loginWithChatGPT: mocks.loginWithChatGPT,
  };
});

let inputCallbacks: any[] = [];

import { useLoginWizard } from "../src/hooks/wizard/useLoginWizard.js";
import { handleProviderStep } from "../src/hooks/wizard/useModelProviders.js";
import { useKeyboardHandler } from "../src/hooks/useKeyboardHandler.js";
import * as loginWizardLogic from "../src/core/loginWizardLogic.js";
import { keyboardAgentRefStub } from "./helpers/keyboardAgentRefMock.js";
import { ensureGlobalConfigDir } from "../src/core/config/paths.js";
import { clearModelConfigCache, getProviders, addProvider } from "../src/core/config/jsonConfig.js";
import type { ChatLine } from "../src/core/slash-commands.js";

describe("ChatGPT OAuth wizard flows never prompt for an API key", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let tempHome = "";
  let addedLines: ChatLine[] = [];
  let activeWizard: any = null;
  let wizardHistory: any[] = [];
  let wizardOptions: string[] = [];
  let wizardSelectedIndex = 0;
  let currentInput = "";

  const mockCtx = {
    setActiveWizard: (w: any) => { activeWizard = w; wizardHistory.push(w); },
    setWizardOptions: (opts: string[]) => { wizardOptions = opts; },
    setWizardSelectedIndex: (idx: number) => { wizardSelectedIndex = idx; },
    addLine: (line: ChatLine) => { addedLines.push(line); },
    setInput: (val: any) => {
      if (typeof val === "function") {
        currentInput = val(currentInput);
      } else {
        currentInput = val;
      }
    },
    setContextLimit: vi.fn(),
    setActiveModel: vi.fn(),
    setWizardIsLoadingModels: vi.fn(),
    wizardSelectedIndex: 0,
    wizardOptions: [] as string[],
    wizardIsLoadingModels: false,
    agentRef: {
      current: {
        isMultiAgent: true,
        ...keyboardAgentRefStub(),
      },
    },
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(inkModule, "useApp").mockReturnValue({ exit: vi.fn() });
    vi.spyOn(inkModule, "useInput").mockImplementation((cb: any) => {
      inputCallbacks.push(cb);
    });
    vi.spyOn(reactModule, "useRef").mockImplementation((val: any) => ({ current: val }));
    vi.spyOn(reactModule, "useCallback").mockImplementation((fn: any) => fn);
    vi.spyOn(reactModule, "useState").mockImplementation((initial: any) => [initial, vi.fn()]);
    vi.spyOn(reactModule, "useEffect").mockImplementation(vi.fn());
    vi.spyOn(reactModule, "createElement").mockImplementation(vi.fn());

    vi.spyOn(reactModule.default, "useRef").mockImplementation((val: any) => ({ current: val }));
    vi.spyOn(reactModule.default, "useCallback").mockImplementation((fn: any) => fn);
    vi.spyOn(reactModule.default, "useState").mockImplementation((initial: any) => [initial, vi.fn()]);
    vi.spyOn(reactModule.default, "useEffect").mockImplementation(vi.fn());
    vi.spyOn(reactModule.default, "createElement").mockImplementation(vi.fn());

    mocks.loginWithChatGPT.mockReset();
    mocks.loginWithChatGPT.mockResolvedValue({
      accessToken: "oauth-token",
      expiresAt: Date.now() + 3600_000,
    });

    originalEnv = { ...process.env };
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "sa-chatgpt-wizard-"));
    process.env.SUPERAGENT_CONFIG_DIR = tempHome;
    addedLines = [];
    activeWizard = null;
    wizardHistory = [];
    wizardOptions = [];
    wizardSelectedIndex = 0;
    currentInput = "";
    inputCallbacks = [];

    ensureGlobalConfigDir();
    clearModelConfigCache();
  });

  afterEach(() => {
    process.env = originalEnv;
    const resolved = path.resolve(tempHome);
    const tmpRoot = path.resolve(os.tmpdir());
    if (resolved.startsWith(tmpRoot) && fs.existsSync(resolved)) {
      try {
        fs.rmSync(resolved, { recursive: true, force: true });
      } catch {
        // Windows may briefly lock config files (watchers); temp cleanup is best-effort.
      }
    }
    clearModelConfigCache();
  });

  it("providerUsesOAuthLogin identifies chatgpt only", () => {
    const fn = (loginWizardLogic as any).providerUsesOAuthLogin;
    expect(typeof fn).toBe("function");
    expect(fn("chatgpt")).toBe(true);
    expect(fn("ChatGPT")).toBe(true);
    expect(fn("openai")).toBe(false);
    expect(fn("ollama")).toBe(false);
    expect(fn("custom")).toBe(false);
    expect(fn(undefined)).toBe(false);
    expect(fn(null)).toBe(false);
  });

  it("/login step 3 for chatgpt runs OAuth immediately and never shows step 5 (API key)", async () => {
    const handler = useLoginWizard(mockCtx as any);

    await handler("", 3, { provider: "chatgpt" });

    expect(mocks.loginWithChatGPT).toHaveBeenCalledTimes(1);
    expect(wizardHistory.some((w) => w?.type === "login" && w?.step === 5)).toBe(false);
    expect(activeWizard.step).toBe(7);
    expect(activeWizard.data.providerType).toBe("chatgpt");
    expect(activeWizard.data.providerApiKey).toBe("");

    const saved = getProviders().find((p) => p.id === "chatgpt");
    expect(saved).toBeTruthy();
    expect(saved?.apiKey ?? "").toBe("");
    expect(saved?.baseUrl).toBe("https://chatgpt.com/backend-api/codex");
  });

  it("/login step 3 for openai still goes to the API key step 5", async () => {
    const handler = useLoginWizard(mockCtx as any);

    await handler("", 3, { provider: "openai" });

    expect(mocks.loginWithChatGPT).not.toHaveBeenCalled();
    expect(activeWizard).toEqual({
      type: "login",
      step: 5,
      data: { provider: "openai", name: "openai" },
    });
  });

  it("/login chatgpt OAuth failure returns to step 3 and saves nothing", async () => {
    mocks.loginWithChatGPT.mockRejectedValue(new Error("browser did not return"));
    const handler = useLoginWizard(mockCtx as any);

    await handler("", 3, { provider: "chatgpt" });

    expect(activeWizard).toEqual({
      type: "login",
      step: 3,
      data: { provider: "chatgpt" },
    });
    expect(getProviders().some((p) => p.id === "chatgpt")).toBe(false);
    expect(addedLines.some((line) => line.content.includes("ChatGPT login failed"))).toBe(true);
  });

  it("/model step 6 for chatgpt runs OAuth, skips step 8 (API key), and saves an empty-key profile", async () => {
    const modelCtx = {
      setActiveWizard: (w: any) => { activeWizard = w; wizardHistory.push(w); },
      setWizardOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardAllOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardSelectedIndex: (idx: number) => { wizardSelectedIndex = idx; },
      addLine: (line: ChatLine) => { addedLines.push(line); },
      setInput: (val: any) => { currentInput = val; },
      setContextLimit: vi.fn(),
      setActiveModel: vi.fn(),
      setWizardIsLoadingModels: vi.fn(),
      wizardSelectedIndex: 0,
      wizardOptions: [] as string[],
      wizardIsLoadingModels: false,
      agentRef: { current: null },
    };
    const extra = {
      presetMode: "single" as const,
      modeLabel: "Single",
      now: Date.now(),
      syncContextManagerModel: vi.fn(),
      getPresetOptionsList: () => [],
      getStep1Options: () => [],
      getProfilePickerOptions: () => [],
      cleanFetchUrl: (url: string | undefined) => url || "",
    };

    await handleProviderStep(
      6,
      "chatgpt-main",
      { providerType: "chatgpt", tier: "superagent" },
      modelCtx as any,
      extra as any,
    );

    expect(mocks.loginWithChatGPT).toHaveBeenCalledTimes(1);
    expect(wizardHistory.some((w) => w?.type === "model" && w?.step === 8)).toBe(false);
    expect(activeWizard.type).toBe("model");
    expect(activeWizard.step).toBe(15);
    expect(activeWizard.data.provider).toBe("chatgpt-main");

    const saved = getProviders().find((p) => p.id === "chatgpt-main");
    expect(saved).toBeTruthy();
    expect(saved?.provider).toBe("chatgpt");
    expect(saved?.apiKey ?? "").toBe("");
    expect(saved?.baseUrl).toBe("https://chatgpt.com/backend-api/codex");
  });

  it("/model step 6 for openai still goes to the API key step 8", async () => {
    const modelCtx = {
      setActiveWizard: (w: any) => { activeWizard = w; wizardHistory.push(w); },
      setWizardOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardAllOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardSelectedIndex: (idx: number) => { wizardSelectedIndex = idx; },
      addLine: (line: ChatLine) => { addedLines.push(line); },
      setInput: (val: any) => { currentInput = val; },
      setContextLimit: vi.fn(),
      setActiveModel: vi.fn(),
      setWizardIsLoadingModels: vi.fn(),
      wizardSelectedIndex: 0,
      wizardOptions: [] as string[],
      wizardIsLoadingModels: false,
      agentRef: { current: null },
    };
    const extra = {
      presetMode: "single" as const,
      modeLabel: "Single",
      now: Date.now(),
      syncContextManagerModel: vi.fn(),
      getPresetOptionsList: () => [],
      getStep1Options: () => [],
      getProfilePickerOptions: () => [],
      cleanFetchUrl: (url: string | undefined) => url || "",
    };

    await handleProviderStep(
      6,
      "openai-main",
      { providerType: "openai", tier: "superagent" },
      modelCtx as any,
      extra as any,
    );

    expect(mocks.loginWithChatGPT).not.toHaveBeenCalled();
    expect(activeWizard.step).toBe(8);
  });

  it("/model chatgpt OAuth failure returns to step 6 and saves nothing", async () => {
    mocks.loginWithChatGPT.mockRejectedValue(new Error("oauth cancelled"));
    const modelCtx = {
      setActiveWizard: (w: any) => { activeWizard = w; wizardHistory.push(w); },
      setWizardOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardAllOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardSelectedIndex: (idx: number) => { wizardSelectedIndex = idx; },
      addLine: (line: ChatLine) => { addedLines.push(line); },
      setInput: (val: any) => { currentInput = val; },
      setContextLimit: vi.fn(),
      setActiveModel: vi.fn(),
      setWizardIsLoadingModels: vi.fn(),
      wizardSelectedIndex: 0,
      wizardOptions: [] as string[],
      wizardIsLoadingModels: false,
      agentRef: { current: null },
    };
    const extra = {
      presetMode: "single" as const,
      modeLabel: "Single",
      now: Date.now(),
      syncContextManagerModel: vi.fn(),
      getPresetOptionsList: () => [],
      getStep1Options: () => [],
      getProfilePickerOptions: () => [],
      cleanFetchUrl: (url: string | undefined) => url || "",
    };

    await handleProviderStep(
      6,
      "chatgpt-main",
      { providerType: "chatgpt", tier: "superagent" },
      modelCtx as any,
      extra as any,
    );

    expect(activeWizard.type).toBe("model");
    expect(activeWizard.step).toBe(6);
    expect(getProviders().some((p) => p.id === "chatgpt-main")).toBe(false);
  });

  it("edit flow for a chatgpt profile skips the API key step 18 and goes straight to base URL step 19", async () => {
    addProvider({
      id: "chatgpt",
      name: "ChatGPT",
      provider: "chatgpt",
      apiKey: "",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    });

    const handler = useLoginWizard(mockCtx as any);
    await handler("1", 17, {});

    expect(activeWizard.step).toBe(19);
    expect(activeWizard.data.providerType).toBe("chatgpt");
    expect(addedLines.some((line) => line.content.includes("Enter new API Key"))).toBe(false);
    expect(addedLines.some((line) => line.content.includes("OAuth"))).toBe(true);
  });

  it("Esc from edit step 19 for chatgpt goes back to the provider list step 17, not API key step 18", async () => {
    useKeyboardHandler({
      activeWizard: {
        type: "login",
        step: 19,
        data: {
          providerId: "chatgpt",
          providerName: "ChatGPT",
          providerType: "chatgpt",
          providerApiKey: "",
          providerBaseUrl: "https://chatgpt.com/backend-api/codex",
          isEdit: "true",
        },
      },
      setActiveWizard: (w: any) => { activeWizard = w; },
      setWizardOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardSelectedIndex: (idx: number) => { wizardSelectedIndex = idx; },
      wizardOptions: [],
      wizardSelectedIndex: 0,
      setInput: mockCtx.setInput,
      addLine: mockCtx.addLine,
      agentRef: mockCtx.agentRef,
      focusedResponseIndex: null,
      focusMode: "input",
      scrollOffset: 0,
      focusedResponseOffset: 0,
      handleWizardSubmit: vi.fn(),
      input: "",
      isPasted: false,
      pastePrefixLength: 0,
      pasteSuffixLength: 0,
    } as any);

    for (const cb of [...inputCallbacks]) {
      cb("escape", { upArrow: false, downArrow: false, return: false, escape: true, tab: false } as any);
    }

    expect(activeWizard.step).toBe(17);
  });

  it("Esc from connection-test step 7 for a new chatgpt profile goes back to profile-name step 3, not API key step 5", async () => {
    useKeyboardHandler({
      activeWizard: {
        type: "login",
        step: 7,
        data: {
          providerId: "chatgpt",
          providerName: "chatgpt",
          providerType: "chatgpt",
          providerApiKey: "",
          providerBaseUrl: "https://chatgpt.com/backend-api/codex",
          fromList: "false",
        },
      },
      setActiveWizard: (w: any) => { activeWizard = w; },
      setWizardOptions: (opts: string[]) => { wizardOptions = opts; },
      setWizardSelectedIndex: (idx: number) => { wizardSelectedIndex = idx; },
      wizardOptions: ["1. Yes, Test Connection", "2. No (Cancel Setup)"],
      wizardSelectedIndex: 0,
      setInput: mockCtx.setInput,
      addLine: mockCtx.addLine,
      agentRef: mockCtx.agentRef,
      focusedResponseIndex: null,
      focusMode: "input",
      scrollOffset: 0,
      focusedResponseOffset: 0,
      handleWizardSubmit: vi.fn(),
      input: "",
      isPasted: false,
      pastePrefixLength: 0,
      pasteSuffixLength: 0,
    } as any);

    for (const cb of [...inputCallbacks]) {
      cb("escape", { upArrow: false, downArrow: false, return: false, escape: true, tab: false } as any);
    }

    expect(activeWizard).toEqual({
      type: "login",
      step: 3,
      data: { provider: "chatgpt" },
    });
  });
});
