import "./mocks/optionalEsmSpies.js";
import { Console } from "node:console";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import * as inkModule from "ink";
import { ChatTextInput } from "../src/components/ChatTextInput.js";

// Ink's patched console expects console.Console under Bun.
if (!console.Console) console.Console = Console;

describe("ChatTextInput bracketed-paste (Ctrl+V image paste)", () => {
  let inputHandler: ((input: string, key: any) => void) | undefined;
  let stdoutWrite: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    inputHandler = undefined;
    stdoutWrite = vi.fn();
    vi.spyOn(inkModule, "useInput").mockImplementation((handler: any) => {
      inputHandler = handler;
    });
    vi.spyOn(inkModule, "useStdin").mockReturnValue({
      internal_eventEmitter: { on: vi.fn(), off: vi.fn() },
    } as any);
    vi.spyOn(inkModule, "useStdout").mockReturnValue({
      stdout: { write: stdoutWrite },
    } as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderInput = (props: Record<string, unknown> = {}) =>
    inkModule.render(
      React.createElement(ChatTextInput, {
        value: "",
        onChange: vi.fn(),
        focus: true,
        ...props,
      }),
      { patchConsole: false }
    );

  it("enables bracketed-paste mode on focus and disables it on unmount", async () => {
    const view = renderInput();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stdoutWrite).toHaveBeenCalledWith("\x1b[?2004h");
    view.unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stdoutWrite).toHaveBeenCalledWith("\x1b[?2004l");
  });

  it("treats an empty bracketed paste (Ink-stripped form) as clipboard image", () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });
    expect(inputHandler).toBeDefined();

    inputHandler!("[200~\x1b[201~", {});

    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("treats an empty bracketed paste (full ESC form) as clipboard image", () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });
    expect(inputHandler).toBeDefined();

    inputHandler!("\x1b[200~\x1b[201~", {});

    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("strips markers from a text bracketed paste and inserts the text", async () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });
    expect(inputHandler).toBeDefined();

    inputHandler!("[200~hello\x1b[201~", {});
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onPasteImage).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledWith("hello");
    for (const call of onChange.mock.calls) {
      expect(String(call[0])).not.toContain("[200~");
      expect(String(call[0])).not.toContain("[201~");
    }
    view.unmount();
  });

  it("handles a text paste split across chunks without triggering image paste", async () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });
    expect(inputHandler).toBeDefined();

    inputHandler!("[200~hel", {});
    inputHandler!("lo\x1b[201~", {});
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onPasteImage).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledWith("hello");
    view.unmount();
  });

  it("triggers image paste only when a split empty paste ends", () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });
    expect(inputHandler).toBeDefined();

    inputHandler!("[200~", {});
    expect(onPasteImage).not.toHaveBeenCalled();

    inputHandler!("\x1b[201~", {});
    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("preserves the raw Ctrl+V fallback", () => {
    const onPasteImage = vi.fn();
    const view = renderInput({ onPasteImage });
    expect(inputHandler).toBeDefined();

    inputHandler!("v", { ctrl: true });

    expect(onPasteImage).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
