import { describe, expect, it, vi } from "vitest";
import { createWindowsDesktopUiAdapter } from "../src/core/desktopUi/adapters/windows.js";
import type { DesktopProcessRunner, SafeProcessRequest } from "../src/core/desktopUi/processRunner.js";
import type { DesktopUiElement, NativeDesktopAction } from "../src/core/desktopUi/types.js";

function decodePowerShell(request: SafeProcessRequest): string {
  const encoded = request.args.at(-1);
  if (!encoded) throw new Error("missing encoded script");
  return Buffer.from(encoded, "base64").toString("utf16le");
}

function element(id: string, center: { x: number; y: number }): DesktopUiElement {
  return {
    id,
    role: "button",
    label: id,
    description: null,
    value: null,
    bounds: { x: center.x - 5, y: center.y - 5, width: 10, height: 10 },
    center,
    source: "accessibility",
    confidence: 1,
    actionable: true,
  };
}

function harness() {
  const scripts: string[] = [];
  const payloads: Record<string, unknown>[] = [];
  const runner: DesktopProcessRunner = {
    run: vi.fn(async (request: SafeProcessRequest) => {
      scripts.push(decodePowerShell(request));
      const raw = request.env?.SUPERAGENT_DESKTOP_UI_PAYLOAD;
      payloads.push(raw ? JSON.parse(raw) : {});
      return { stdout: '{"ok":true}', stderr: "", exitCode: 0 };
    }),
  };
  return { adapter: createWindowsDesktopUiAdapter(runner), scripts, payloads };
}

const target = { pid: 123, nativeId: "456" };

describe("Desktop Live agent action parity (Windows input script)", () => {
  it("dispatches a double click through one verified SendInput batch", async () => {
    const { adapter, scripts, payloads } = harness();
    const action: NativeDesktopAction = {
      kind: "double_click", target, point: { x: 20, y: 30 }, element: element("a1", { x: 20, y: 30 }),
    };
    await adapter.dispatch(action);
    expect(payloads[0]).toMatchObject({ kind: "double_click", x: 20, y: 30, pid: 123, nativeId: "456" });
    expect(scripts[0]).toContain("DoubleClick($hwnd)");
    expect(scripts[0]).toContain('"double_click"');
    expect(scripts[0]).not.toContain("mouse_event(");
  });

  it("dispatches a right click with the right-button flags only", async () => {
    const { adapter, scripts, payloads } = harness();
    const action: NativeDesktopAction = {
      kind: "right_click", target, point: { x: 11, y: 12 }, element: element("a1", { x: 11, y: 12 }),
    };
    await adapter.dispatch(action);
    expect(payloads[0]).toMatchObject({ kind: "right_click", x: 11, y: 12 });
    expect(scripts[0]).toContain("RightClick($hwnd)");
    expect(scripts[0]).toContain("MouseInput(0x0008, 0), MouseInput(0x0010, 0)");
  });

  it("dispatches a semantic drag and passes both verified element centers", async () => {
    const { adapter, scripts, payloads } = harness();
    const action: NativeDesktopAction = {
      kind: "drag",
      target,
      point: { x: 10, y: 10 },
      element: element("a1", { x: 10, y: 10 }),
      endPoint: { x: 90, y: 70 },
      endElement: element("a2", { x: 90, y: 70 }),
    };
    await adapter.dispatch(action);
    expect(payloads[0]).toMatchObject({ kind: "drag", x: 10, y: 10, endX: 90, endY: 70 });
    expect(scripts[0]).toContain("Drag($hwnd, $startX, $startY, $endX, $endY)");
    expect(scripts[0]).toContain("Assert-Point $endX $endY");
  });

  it("dispatches a paste through the OS clipboard and a CTRL+V chord", async () => {
    const { adapter, scripts, payloads } = harness();
    const action: NativeDesktopAction = {
      kind: "paste", target, element: element("a1", { x: 5, y: 5 }), text: "bounded text",
    };
    await adapter.dispatch(action);
    expect(payloads[0]).toMatchObject({ kind: "paste", text: "bounded text" });
    expect(scripts[0]).toContain("Set-Clipboard -Value ([string]$payload.text)");
    expect(scripts[0]).toContain("KeyChord($hwnd, [UInt16]0x56, [UInt16[]]@(0x11))");
  });
});
