import "./mocks/optionalEsmSpies.js";
import { afterEach, describe, expect, it } from "vitest";
import React from "react";
import { render } from "ink-testing-library";
import {
  QueuedMessagesPreview,
  queuedMessagePreviewText,
} from "../src/components/queued-messages-preview.js";

/**
 * Regression coverage for the missing queued-message preview: after choosing
 * Queue/Insert in the submit dialog, the queued content must stay visible
 * above the input (persistent strip) until the agent drains the queue —
 * previously only a system line remained in the transcript.
 */

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

describe("queuedMessagePreviewText", () => {
  it("passes plain strings through", () => {
    expect(queuedMessagePreviewText("fix the build")).toBe("fix the build");
  });

  it("joins text parts of a multimodal message", () => {
    expect(
      queuedMessagePreviewText([
        { type: "text", text: "look at" },
        { type: "text", text: "this screenshot" },
      ]),
    ).toBe("look at this screenshot");
  });

  it("annotates image attachments like the user line does", () => {
    expect(
      queuedMessagePreviewText([
        { type: "text", text: "analyze" },
        { type: "image", image: "base64", mimeType: "image/png" },
        { type: "image", image: "base64", mimeType: "image/png" },
      ]),
    ).toBe("analyze 📎×2");
    expect(
      queuedMessagePreviewText([{ type: "image", image: "base64", mimeType: "image/png" }]),
    ).toBe("[1 image]");
  });

  it("falls back for unknown shapes instead of throwing", () => {
    expect(queuedMessagePreviewText(undefined)).toBe("[multimodal message]");
    expect(queuedMessagePreviewText(null)).toBe("[multimodal message]");
    expect(queuedMessagePreviewText(42)).toBe("[multimodal message]");
    expect(queuedMessagePreviewText([])).toBe("[multimodal message]");
  });
});

describe("QueuedMessagesPreview", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    cleanups.splice(0).forEach((cleanup) => cleanup());
  });

  function mount(queued: unknown[]) {
    const instance = render(React.createElement(QueuedMessagesPreview, { queued }));
    cleanups.push(() => instance.unmount());
    return () => stripAnsi(instance.lastFrame() ?? "");
  }

  it("renders nothing when the queue is empty", () => {
    expect(mount([])()).toBe("");
  });

  it("renders each queued message preview", () => {
    const frame = mount(["first queued thought", "second queued thought"])();
    expect(frame).toContain("⏳ Queued: first queued thought");
    expect(frame).toContain("⏳ Queued: second queued thought");
  });

  it("shows only the first line of a multiline queued message", () => {
    const frame = mount(["line one\nline two should stay hidden"])();
    expect(frame).toContain("line one");
    expect(frame).not.toContain("line two should stay hidden");
  });

  it("caps shown items and reports the remainder", () => {
    const frame = mount(["m1", "m2", "m3", "m4", "m5"])();
    expect(frame).toContain("m1");
    expect(frame).toContain("m3");
    expect(frame).not.toContain("m4");
    expect(frame).toContain("+2 more queued");
  });

  it("previews multimodal queued items", () => {
    const frame = mount([
      [
        { type: "text", text: "check this image" },
        { type: "image", image: "base64", mimeType: "image/png" },
      ],
    ])();
    expect(frame).toContain("check this image 📎×1");
  });
});
