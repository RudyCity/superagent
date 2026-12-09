import "./mocks/optionalEsmSpies.js";
import { describe, it, expect, vi, beforeEach } from "vitest";
import * as reactModule from "react";
import * as inkModule from "ink";
import { useKeyboardHandler } from "../src/hooks/useKeyboardHandler.js";
import { useDashboardKeyboard } from "../src/hooks/useDashboardKeyboard.js";
import { createKeyboardAgentRefMock } from "./helpers/keyboardAgentRefMock.js";

let inputCallbacks: any[] = [];


describe("Tab Suggestion Cycling", () => {
  beforeEach(() => {
    inputCallbacks = [];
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
  });

  it("should cycle suggestions in useKeyboardHandler (Single-Agent mode)", () => {
    const setInputMock = vi.fn();
    const setLastTabPrefixMock = vi.fn();
    const suggestions = ["/worktree", "/worktrees"];

    // First Tab press: starting cycle
    useKeyboardHandler({
      input: "/work",
      setInput: setInputMock,
      agentRef: createKeyboardAgentRefMock(),
      lastTabPrefix: null,
      setLastTabPrefix: setLastTabPrefixMock,
      suggestions,
      commands: ["/worktree", "/worktrees"],
      isProcessing: false,
    } as any);

    expect(inputCallbacks.length).toBeGreaterThan(0);
    const cb = inputCallbacks[0];
    cb("", { tab: true });

    expect(setLastTabPrefixMock).toHaveBeenCalledWith("/work");
    expect(setInputMock).toHaveBeenCalledWith("/worktree");

    // Second Tab press: cycling to next item
    inputCallbacks = [];
    useKeyboardHandler({
      input: "/worktree",
      setInput: setInputMock,
      agentRef: createKeyboardAgentRefMock(),
      lastTabPrefix: "/work",
      setLastTabPrefix: setLastTabPrefixMock,
      suggestions,
      commands: ["/worktree", "/worktrees"],
      isProcessing: false,
    } as any);

    const cb2 = inputCallbacks[0];
    cb2("", { tab: true });

    expect(setInputMock).toHaveBeenCalledWith("/worktrees");
  });

  it("should cycle suggestions in useDashboardKeyboard (Multi-Agent mode)", () => {
    const setQueryMock = vi.fn();
    const setLastTabPrefixMock = vi.fn();
    const suggestions = ["/worktree", "/worktrees"];

    // First Tab press: starting cycle
    useDashboardKeyboard({
      query: "/work",
      setQuery: setQueryMock,
      lastTabPrefix: null,
      setLastTabPrefix: setLastTabPrefixMock,
      suggestions,
      focusArea: "input",
      isProcessing: false,
      setIsPasted: vi.fn(),
    } as any);

    expect(inputCallbacks.length).toBeGreaterThan(0);
    const cb = inputCallbacks[0];
    cb("", { tab: true });

    expect(setLastTabPrefixMock).toHaveBeenCalledWith("/work");
    expect(setQueryMock).toHaveBeenCalledWith("/worktree");

    // Second Tab press: cycling to next item
    inputCallbacks = [];
    useDashboardKeyboard({
      query: "/worktree",
      setQuery: setQueryMock,
      lastTabPrefix: "/work",
      setLastTabPrefix: setLastTabPrefixMock,
      suggestions,
      focusArea: "input",
      isProcessing: false,
      setIsPasted: vi.fn(),
    } as any);

    const cb2 = inputCallbacks[0];
    cb2("", { tab: true });

    expect(setQueryMock).toHaveBeenCalledWith("/worktrees");
  });

  it("should autocomplete with a trailing space and clear prefix when there is only one suggestion in useKeyboardHandler", () => {
    const setInputMock = vi.fn();
    const setLastTabPrefixMock = vi.fn();
    const suggestions = ["/terminal"];

    useKeyboardHandler({
      input: "/term",
      setInput: setInputMock,
      agentRef: createKeyboardAgentRefMock(),
      lastTabPrefix: null,
      setLastTabPrefix: setLastTabPrefixMock,
      suggestions,
      commands: ["/terminal"],
      isProcessing: false,
    } as any);

    expect(inputCallbacks.length).toBeGreaterThan(0);
    const cb = inputCallbacks[0];
    cb("", { tab: true });

    expect(setInputMock).toHaveBeenCalledWith("/terminal ");
    expect(setLastTabPrefixMock).toHaveBeenCalledWith(null);
  });

  it("should autocomplete with a trailing space and clear prefix when there is only one suggestion in useDashboardKeyboard", () => {
    const setQueryMock = vi.fn();
    const setLastTabPrefixMock = vi.fn();
    const suggestions = ["/terminal"];

    useDashboardKeyboard({
      query: "/term",
      setQuery: setQueryMock,
      lastTabPrefix: null,
      setLastTabPrefix: setLastTabPrefixMock,
      suggestions,
      focusArea: "input",
      isProcessing: false,
      setIsPasted: vi.fn(),
    } as any);

    expect(inputCallbacks.length).toBeGreaterThan(0);
    const cb = inputCallbacks[0];
    cb("", { tab: true });

    expect(setQueryMock).toHaveBeenCalledWith("/terminal ");
    expect(setLastTabPrefixMock).toHaveBeenCalledWith(null);
  });
});
