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

  it("treats a CSI-u Ctrl+V (Ink-stripped form) as clipboard paste, not text", async () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });

    inputHandler!("[118;5u", {});
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("treats a CSI-u Ctrl+V (full ESC form, ctrl+shift) as clipboard paste", async () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });

    inputHandler!("\x1b[118;6u", {});
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("treats Alt+V as clipboard paste instead of typing a stray v", async () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn();
    const view = renderInput({ onChange, onPasteImage });

    inputHandler!("v", { meta: true });
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("inserts clipboard text resolved by onPasteImage at the cursor", async () => {
    const onChange = vi.fn();
    const onPasteImage = vi.fn().mockResolvedValue("hello");
    const view = renderInput({ onChange, onPasteImage });

    inputHandler!("v", { ctrl: true });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(onChange).toHaveBeenCalledWith("hello");
    view.unmount();
  });

  it("throttles repeated Ctrl+V triggers (key repeat / double delivery)", () => {
    const onPasteImage = vi.fn();
    const view = renderInput({ onPasteImage });

    inputHandler!("v", { ctrl: true });
    inputHandler!("v", { ctrl: true });
    inputHandler!("[118;5u", {});

    expect(onPasteImage).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it("attaches a bracketed paste that is an image file path instead of inserting it", () => {
    const onChange = vi.fn();
    const onAttachImage = vi.fn();
    const view = renderInput({ value: "look: ", onChange, onAttachImage });

    inputHandler!("[200~C:\\pics\\shot.png\x1b[201~", {});

    expect(onAttachImage).toHaveBeenCalledTimes(1);
    expect(onAttachImage).toHaveBeenCalledWith("C:\\pics\\shot.png");
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("attaches an image path paste split across chunks", async () => {
    const onChange = vi.fn();
    const onAttachImage = vi.fn();
    const view = renderInput({ onChange, onAttachImage });

    inputHandler!("[200~C:\\pics\\", {});
    expect(onAttachImage).not.toHaveBeenCalled();
    inputHandler!("shot.png\x1b[201~", {});
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onAttachImage).toHaveBeenCalledTimes(1);
    expect(onAttachImage).toHaveBeenCalledWith("C:\\pics\\shot.png");
    expect(onChange).not.toHaveBeenCalled();
    view.unmount();
  });

  it("still inserts a bracketed paste that merely contains a path as part of a sentence", async () => {
    const onChange = vi.fn();
    const onAttachImage = vi.fn();
    const view = renderInput({ onChange, onAttachImage });

    inputHandler!("[200~see C:\\pics\\shot.png for details\x1b[201~", {});
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onAttachImage).not.toHaveBeenCalled();
    expect(onChange).toHaveBeenCalledWith("see C:\\pics\\shot.png for details");
    view.unmount();
  });

  it("flushes buffered paste text when the end marker never arrives", async () => {
    const onChange = vi.fn();
    const view = renderInput({ onChange });

    inputHandler!("[200~hel", {});
    // Simulate the >2s abandonment window passing before the next chunk.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3000);
    inputHandler!("lo", {});
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(onChange).toHaveBeenCalledWith("hello");
    view.unmount();
  });
});
