import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import path from "path";
import os from "os";

import * as reactModule from "react";
import * as inkModule from "ink";

const mocks = vi.hoisted(() => ({
  loginWithChatGPT: vi.fn(),
  fetchChatGPTModels: vi.fn(),
  loginWithAntigravity: vi.fn(),
  fetchAntigravityModels: vi.fn(),
  testCustomProviderMessage: vi.fn(),
  runChatTurn: vi.fn(),
}));

vi.mock("../src/core/chatgptAuth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/chatgptAuth.js")>();
  return {
    ...actual,
    loginWithChatGPT: mocks.loginWithChatGPT,
    fetchChatGPTModels: mocks.fetchChatGPTModels,
  };
});

vi.mock("../src/core/antigravityAuth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/antigravityAuth.js")>();
  return {
    ...actual,
    loginWithAntigravity: mocks.loginWithAntigravity,
    fetchAntigravityModels: mocks.fetchAntigravityModels,
  };
});

vi.mock("../src/core/loginWizardLogic.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/loginWizardLogic.js")>();
  return {
    ...actual,
    testCustomProviderMessage: mocks.testCustomProviderMessage,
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
import { getActivePreset, setAllTierModels, switchActiveProvider } from "../src/core/config.js";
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
    setIsProcessing: vi.fn(),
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
    runChatTurn: mocks.runChatTurn,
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
    mocks.fetchChatGPTModels.mockReset();
    mocks.fetchChatGPTModels.mockResolvedValue(["gpt-6-luna", "gpt-5.6-luna"]);
    mocks.loginWithAntigravity.mockReset();
    mocks.loginWithAntigravity.mockResolvedValue({
      accessToken: "agy-token",
      refreshToken: "agy-ms",
      projectId: "proj-1",
      expiresAt: Date.now() + 3600_000,
    });
    mocks.fetchAntigravityModels.mockReset();
    mocks.fetchAntigravityModels.mockResolvedValue(["gemini-3-pro", "gemini-3-flash"]);
    mocks.testCustomProviderMessage.mockReset();
    mocks.testCustomProviderMessage.mockResolvedValue({ ok: true, text: "hi" });
    mocks.runChatTurn.mockReset();
    mocks.runChatTurn.mockResolvedValue({ ok: true });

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

  it("/login chatgpt shows the loading step 20 while waiting, including the authorize URL once available", async () => {
    const authUrl = "https://auth.openai.com/oauth/authorize?state=test";
    mocks.loginWithChatGPT.mockImplementation(async (opts: any) => {
      opts?.onAuthorizeUrl?.(new URL(authUrl));
      return { accessToken: "oauth-token", expiresAt: Date.now() + 3600_000 };
    });
    const handler = useLoginWizard(mockCtx as any);

    await handler("", 3, { provider: "chatgpt" });

    const loadingIdx = wizardHistory.findIndex((w) => w?.type === "login" && w?.step === 20);
    const authUrlIdx = wizardHistory.findIndex((w) => w?.type === "login" && w?.step === 20 && w?.data?.authUrl === authUrl);
    const doneIdx = wizardHistory.findIndex((w) => w?.type === "login" && w?.step === 7);
    expect(loadingIdx).toBeGreaterThanOrEqual(0);
    expect(authUrlIdx).toBeGreaterThan(loadingIdx);
    expect(doneIdx).toBeGreaterThan(authUrlIdx);
    expect(wizardHistory.some((w) => w?.type === "login" && w?.step === 5)).toBe(false);
  });

  it("/model chatgpt shows the loading step 70 while waiting, including the authorize URL once available", async () => {
    const authUrl = "https://auth.openai.com/oauth/authorize?state=model";
    mocks.loginWithChatGPT.mockImplementation(async (opts: any) => {
      opts?.onAuthorizeUrl?.(new URL(authUrl));
      return { accessToken: "oauth-token", expiresAt: Date.now() + 3600_000 };
    });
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

    await handleProviderStep(6, "chatgpt-main", { providerType: "chatgpt", tier: "superagent" }, modelCtx as any, extra as any);

    const loadingIdx = wizardHistory.findIndex((w) => w?.type === "model" && w?.step === 70);
    const authUrlIdx = wizardHistory.findIndex((w) => w?.type === "model" && w?.step === 70 && w?.data?.authUrl === authUrl);
    const doneIdx = wizardHistory.findIndex((w) => w?.type === "model" && w?.step === 15);
    expect(loadingIdx).toBeGreaterThanOrEqual(0);
    expect(authUrlIdx).toBeGreaterThan(loadingIdx);
    expect(doneIdx).toBeGreaterThan(authUrlIdx);
    expect(wizardHistory.some((w) => w?.type === "model" && w?.step === 8)).toBe(false);
  });

  it("submitting on the /model loading step 70 is a no-op (fallback must not close the wizard)", async () => {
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

    const handled = await handleProviderStep(70, "gpt-5-codex", { providerType: "chatgpt", tier: "superagent" }, modelCtx as any, extra as any);

    expect(handled).toBe(true);
    expect(wizardHistory).toHaveLength(0);
    expect(mocks.loginWithChatGPT).not.toHaveBeenCalled();
  });

  it("Esc during the /login ChatGPT loading step 20 is ignored with a hint (OAuth keeps waiting)", async () => {
    useKeyboardHandler({
      activeWizard: { type: "login", step: 20, data: { provider: "chatgpt", name: "chatgpt" } },
      setActiveWizard: (w: any) => { activeWizard = w; wizardHistory.push(w); },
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

    expect(wizardHistory).toHaveLength(0);
    expect(addedLines.some((line) => line.content.includes("OAuth login in progress"))).toBe(true);
  });

  it("Esc during the /model ChatGPT loading step 70 is ignored with a hint (OAuth keeps waiting)", async () => {
    useKeyboardHandler({
      activeWizard: { type: "model", step: 70, data: { providerType: "chatgpt", tier: "superagent" } },
      setActiveWizard: (w: any) => { activeWizard = w; wizardHistory.push(w); },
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

    expect(wizardHistory).toHaveLength(0);
    expect(addedLines.some((line) => line.content.includes("OAuth login in progress"))).toBe(true);
  });

  it("CLI `login chatgpt` animates a spinner while waiting, prints the authorize URL, then succeeds", async () => {
    const { handleLoginCliCommand } = await import("../src/core/commands/loginCliHandler.js");
    const authUrl = "https://auth.openai.com/oauth/authorize?state=cli";
    mocks.loginWithChatGPT.mockImplementation(async (opts: any) => {
      opts?.onAuthorizeUrl?.(new URL(authUrl));
      await new Promise((resolve) => setTimeout(resolve, 260));
      return { accessToken: "oauth-token", expiresAt: Date.now() + 3600_000 };
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as any);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((() => true) as any);

    await handleLoginCliCommand(["chatgpt"]);

    const writes = writeSpy.mock.calls.map((c) => String(c[0]));
    expect(writes.some((w) => w.includes("Opening your browser for ChatGPT login"))).toBe(true);
    expect(writes.some((w) => w.includes("Waiting for ChatGPT login"))).toBe(true);
    expect(new Set(writes.filter((w) => w.includes("Waiting for ChatGPT login"))).size).toBeGreaterThan(1);
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes(authUrl))).toBe(true);
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes("ChatGPT login successful"))).toBe(true);
    expect(exitSpy).toHaveBeenCalledWith(0);
    expect(getProviders().some((p) => p.id === "chatgpt")).toBe(true);
  });

  it("CLI login sets the tier model from the live endpoint list, not a hardcoded slug", async () => {
    const { handleLoginCliCommand } = await import("../src/core/commands/loginCliHandler.js");
    const config = await import("../src/core/config.js");
    const setAllSpy = vi.spyOn(config, "setAllTierModels").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((() => {}) as any);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation((() => true) as any);

    await handleLoginCliCommand(["chatgpt"]);

    expect(mocks.fetchChatGPTModels).toHaveBeenCalled();
    expect(setAllSpy).toHaveBeenCalledWith("single", "gpt-6-luna", "chatgpt");
  });

  it("fetchModelsForProvider returns the live ChatGPT endpoint list", async () => {
    const { fetchModelsForProvider } = await import("../src/core/loginWizardLogic.js");
    await expect(fetchModelsForProvider("chatgpt", "", "")).resolves.toEqual(["gpt-6-luna", "gpt-5.6-luna"]);
  });

  it("fetchModelsForProvider falls back to the static list when the ChatGPT endpoint fails", async () => {
    mocks.fetchChatGPTModels.mockRejectedValue(new Error("HTTP 401"));
    const { fetchModelsForProvider, getFallbackModels } = await import("../src/core/loginWizardLogic.js");
    await expect(fetchModelsForProvider("chatgpt", "", "")).resolves.toEqual(getFallbackModels("chatgpt"));
    expect(getFallbackModels("chatgpt")).not.toContain("gpt-5-codex");
  });

  it("pickChatGPTTestModel prefers the first live model and falls back to the static test model", async () => {
    const { pickChatGPTTestModel, resolveTestModel } = await import("../src/core/loginWizardLogic.js");
    expect(pickChatGPTTestModel(["gpt-6-luna", "gpt-5.6-luna"], "")).toBe("gpt-6-luna");
    expect(pickChatGPTTestModel([], "")).toBe(resolveTestModel("chatgpt", ""));
    expect(resolveTestModel("chatgpt", "")).not.toBe("gpt-5-codex");
  });

  it("step 9 test message for chatgpt runs as a real session turn", async () => {
    addProvider({
      id: "chatgpt",
      name: "ChatGPT",
      provider: "chatgpt",
      apiKey: "",
      baseUrl: "https://chatgpt.com/backend-api/codex",
    });
    const handler = useLoginWizard(mockCtx as any);

    await handler("hai", 9, {
      providerId: "chatgpt",
      providerName: "ChatGPT",
      providerType: "chatgpt",
      providerApiKey: "",
      providerBaseUrl: "https://chatgpt.com/backend-api/codex",
      selectedModel: "gpt-6-luna",
    });

    // The Codex backend has no /chat/completions (404 there), and the test must
    // go through the real agent turn instead of any one-shot probe.
    expect(mocks.testCustomProviderMessage).not.toHaveBeenCalled();
    expect(mocks.runChatTurn).toHaveBeenCalledTimes(1);
    expect(mocks.runChatTurn.mock.calls[0]).toEqual(["hai", "❯ [Test to gpt-6-luna]: hai"]);
    expect(activeWizard).toBeNull();
  });

  it("step 9 test message for custom endpoints applies the model and runs a real turn", async () => {
    addProvider({
      id: "custom-main",
      name: "Custom Main",
      provider: "custom",
      apiKey: "sk-test",
      baseUrl: "http://127.0.0.1:9/v1",
    });
    switchActiveProvider("custom-main");
    setAllTierModels("single", "baseline-model", "custom-main");
    const handler = useLoginWizard(mockCtx as any);

    await handler("hai", 9, {
      providerId: "custom-main",
      providerName: "Custom Main",
      providerType: "custom",
      providerApiKey: "sk-test",
      providerBaseUrl: "http://127.0.0.1:9/v1",
      selectedModel: "claude-test",
    });

    expect(mocks.testCustomProviderMessage).not.toHaveBeenCalled();
    expect(mocks.runChatTurn).toHaveBeenCalledWith("hai", "❯ [Test to claude-test]: hai");
    // The turn must run against the model under test, not the previous preset.
    expect(getActivePreset<any>("single")?.models?.superagent?.model).toBe("claude-test");
  });

  it("step 9 restores the previous model when the real turn fails", async () => {
    addProvider({
      id: "custom-main",
      name: "Custom Main",
      provider: "custom",
      apiKey: "sk-test",
      baseUrl: "http://127.0.0.1:9/v1",
    });
    switchActiveProvider("custom-main");
    setAllTierModels("single", "baseline-model", "custom-main");
    mocks.runChatTurn.mockResolvedValue({ ok: false, error: "boom" });
    const handler = useLoginWizard(mockCtx as any);

    await handler("hai", 9, {
      providerId: "custom-main",
      providerName: "Custom Main",
      providerType: "custom",
      providerApiKey: "sk-test",
      providerBaseUrl: "http://127.0.0.1:9/v1",
      selectedModel: "claude-test",
    });

    expect(getActivePreset<any>("single")?.models?.superagent?.model).toBe("baseline-model");
    expect(addedLines.some((l) => l.content.includes("previous model restored"))).toBe(true);
  });

  it("step 9 /skip still persists the selected model for real turns", async () => {
    addProvider({
      id: "custom-main",
      name: "Custom Main",
      provider: "custom",
      apiKey: "sk-test",
      baseUrl: "http://127.0.0.1:9/v1",
    });
    switchActiveProvider("custom-main");
    setAllTierModels("single", "baseline-model", "custom-main");
    const handler = useLoginWizard(mockCtx as any);

    await handler("/skip", 9, {
      providerId: "custom-main",
      providerName: "Custom Main",
      providerType: "custom",
      providerApiKey: "sk-test",
      providerBaseUrl: "http://127.0.0.1:9/v1",
      selectedModel: "claude-test",
    });

    expect(mocks.runChatTurn).not.toHaveBeenCalled();
    expect(getActivePreset<any>("single")?.models?.superagent?.model).toBe("claude-test");
  });

  it("/login step 3 for antigravity runs Antigravity OAuth and never shows step 5 (API key)", async () => {
    const handler = useLoginWizard(mockCtx as any);

    await handler("", 3, { provider: "antigravity" });

    expect(mocks.loginWithAntigravity).toHaveBeenCalledTimes(1);
    expect(mocks.loginWithChatGPT).not.toHaveBeenCalled();
    expect(wizardHistory.some((w) => w?.type === "login" && w?.step === 20)).toBe(true);
    expect(wizardHistory.some((w) => w?.type === "login" && w?.step === 5)).toBe(false);
    expect(activeWizard.step).toBe(7);
    expect(activeWizard.data.providerType).toBe("antigravity");
    const saved = getProviders().find((p) => p.id === "antigravity");
    expect(saved).toBeTruthy();
    expect(saved?.apiKey ?? "").toBe("");
    expect(saved?.baseUrl).toBe("https://daily-cloudcode-pa.googleapis.com");
  });

  it("/model step 6 for antigravity runs Antigravity OAuth, skips step 8, and saves an empty-key profile", async () => {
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

    await handleProviderStep(6, "agy-main", { providerType: "antigravity", tier: "superagent" }, modelCtx as any, extra as any);

    expect(mocks.loginWithAntigravity).toHaveBeenCalledTimes(1);
    expect(mocks.loginWithChatGPT).not.toHaveBeenCalled();
    expect(wizardHistory.some((w) => w?.type === "model" && w?.step === 70)).toBe(true);
    expect(wizardHistory.some((w) => w?.type === "model" && w?.step === 8)).toBe(false);
    expect(activeWizard.step).toBe(15);
    const saved = getProviders().find((p) => p.id === "agy-main");
    expect(saved?.provider).toBe("antigravity");
    expect(saved?.apiKey ?? "").toBe("");
    expect(saved?.baseUrl).toBe("https://daily-cloudcode-pa.googleapis.com");
  });

  it("edit flow for an antigravity profile skips the API key step 18", async () => {
    addProvider({
      id: "antigravity",
      name: "Antigravity",
      provider: "antigravity",
      apiKey: "",
      baseUrl: "https://daily-cloudcode-pa.googleapis.com",
    });
    const handler = useLoginWizard(mockCtx as any);
    await handler("1", 17, {});
    expect(activeWizard.step).toBe(19);
    expect(activeWizard.data.providerType).toBe("antigravity");
    expect(addedLines.some((line) => line.content.includes("Enter new API Key"))).toBe(false);
  });

  it("fetchModelsForProvider returns the live Antigravity catalog and falls back when it fails", async () => {
    const { fetchModelsForProvider, getFallbackModels } = await import("../src/core/loginWizardLogic.js");
    await expect(fetchModelsForProvider("antigravity", "", "")).resolves.toEqual(["gemini-3-pro", "gemini-3-flash"]);
    mocks.fetchAntigravityModels.mockRejectedValue(new Error("HTTP 403"));
    await expect(fetchModelsForProvider("antigravity", "", "")).resolves.toEqual(getFallbackModels("antigravity"));
  });

  it("CLI login antigravity sets the tier model from the live catalog", async () => {
    const { handleLoginCliCommand } = await import("../src/core/commands/loginCliHandler.js");
    const config = await import("../src/core/config.js");
    const setAllSpy = vi.spyOn(config, "setAllTierModels").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((() => {}) as any);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation((() => true) as any);

    await handleLoginCliCommand(["antigravity"]);

    expect(mocks.loginWithAntigravity).toHaveBeenCalled();
    expect(mocks.fetchAntigravityModels).toHaveBeenCalled();
    expect(setAllSpy).toHaveBeenCalledWith("single", "gemini-3-pro", "antigravity");
    expect(getProviders().some((p) => p.id === "antigravity")).toBe(true);
  });
});
