import { describe, it, expect } from "vitest";
import { RealtimeAdvisor } from "../src/core/advisor.js";
import { computeResultSignature, detectCycle, buildCallKey, extractCycleTargetDetails } from "../src/core/advisorHelpers.js";
import type { ToolCall, ToolResult } from "../src/core/conversation.js";

/**
 * Every tool output below is copied verbatim from ~/.superagent-r/history.db.
 * Only the ordering of the last case is modelled: those two snapshots were
 * captured four steps apart in the original session.
 *
 * Loop case: session sess_1791548128354_4rw3e3 (Laris.click admin, Chrome CDP).
 * Collision case: session sess_1791524392194_kjpwng (console.groq.com sign-in, Chrome CDP).
 */

const CLICK_48: ToolCall = {"name":"control_chrome_cdp","args":{"command":"click","index":48}};
const TYPE_49: ToolCall = {"name":"control_chrome_cdp","args":{"command":"type","index":49,"text":"Barang Baru"}};
const CLICK_8: ToolCall = {"name":"control_chrome_cdp","args":{"command":"click","index":8}};
const SNAPSHOT: ToolCall = {"name":"control_chrome_cdp","args":{"command":"snapshot"}};
const READ_PAGE: ToolCall = { name: "control_chrome_cdp", args: { command: "read_page" } };

const CLICK_48_RESULT = "control_chrome_cdp: clicked <button> \"TAMBAH PRODUK\".";
const TYPE_49_RESULT = "control_chrome_cdp failed: Timed out after 20000ms waiting for CDP 'Runtime.evaluate' response from the target tab.";
const CLICK_8_RESULT = "control_chrome_cdp: clicked <a> \"Submisi Form\".";
const SNAPSHOT_RESULT = "control_chrome_cdp: snapshot of 'Laris.click — Platform E-Commerce, Checkout Link &amp; Membe… [truncated, 73 chars total]' - 100 interactive element(s) (compact) (limited to 100).\n\nView Mode: [FORM_VIEW]\nHeadings: [H1] SUBMISI DYNAMIC FORM LEADS\nUse click/type with {\"index\": N}.\n[0] <a> \"OVERVIEW\"\n[1] <button> \"KATALOG\"\n[2] <a> \"Produk\"\n[3] <a> \"Kategori\"\n[4] <a> \"Media & File\"\n[5] <button> \"PENJUALAN\"\n[6] <a> \"Orders\"\n[7] <a> \"Checkout Links\"\n[8] <a> \"Submisi Form\"\n[9] <a> \"Kupon & Diskon\"\n[10] <a> \"Laporan Penjualan\"\n[11] <a> \"Keranjang Terlantar\"\n[12] <button> \"MARKETING\"\n[13] <a> \"Broadcast Email\"\n[14] <a> \"Ulasan Produk\"\n... [truncated — 85 more line(s) omitted for token efficiency]";
const SIGNED_IN_EMPTY_EMAIL = "control_chrome_cdp: snapshot of 'GroqCloud' - 7 interactive element(s) (compact).\nUse click/type with {\"index\": N}.\n[0] <button> [type=\"button\" id=\"oauth-google\"] \"Continue with Google\"\n[1] <button> [type=\"button\" id=\"oauth-github\"] \"Continue with GitHub\"\n[2] <button> [type=\"button\" id=\"sso-discovery\"] \"Continue with SSO\"\n[3] <input> [type=\"email\" id=\"email-input\"] \"Email\"\n[4] <button> [type=\"submit\"] \"Continue with email\"\n[5] <a> \"Services Agreement\"\n[6] <a> \"Privacy Policy\"";
const SIGNED_IN_FILLED_EMAIL = "control_chrome_cdp: snapshot of 'GroqCloud' - 7 interactive element(s) (compact).\nUse click/type with {\"index\": N}.\n[0] <button> [type=\"button\" id=\"oauth-google\"] \"Continue with Google\"\n[1] <button> [type=\"button\" id=\"oauth-github\"] \"Continue with GitHub\"\n[2] <button> [type=\"button\" id=\"sso-discovery\"] \"Continue with SSO\"\n[3] <input> [type=\"email\" id=\"email-input\"] \"temp@example.com\"\n[4] <button> [type=\"submit\"] \"Continue with email\"\n[5] <a> \"Services Agreement\"\n[6] <a> \"Privacy Policy\"";

const asResult = (call: ToolCall, result: string, id: string): ToolResult => ({
  toolCallId: id,
  name: call.name,
  result,
});

const asCall = (call: ToolCall, id: string): ToolCall => ({ ...call, id });

describe("advisor cycle signature on recorded Chrome payloads", () => {
  it("still stops a genuine recorded click/snapshot loop when results are hashed in full", () => {
    const advisor = new RealtimeAdvisor({
      enableLogging: false,
      enablePatternMemory: false,
      enableAdaptiveScaling: false,
      warningThreshold: 3,
      pauseThreshold: 5,
    });

    // Steps 3-9 of the recording: click, failed type, then click/snapshot twice.
    const sequence: Array<[ToolCall, string]> = [
      [CLICK_48, CLICK_48_RESULT],
      [TYPE_49, TYPE_49_RESULT],
      [CLICK_8, CLICK_8_RESULT],
      [SNAPSHOT, SNAPSHOT_RESULT],
      [CLICK_8, CLICK_8_RESULT],
      [SNAPSHOT, SNAPSHOT_RESULT],
    ];
    sequence.forEach(([call, result], index) => {
      advisor.evaluateStep([asCall(call, "loop-" + index)], [asResult(call, result, "loop-" + index)]);
    });

    const verdict = advisor.evaluateStep([asCall(CLICK_8, "loop-6")], [asResult(CLICK_8, CLICK_8_RESULT, "loop-6")]);
    expect(verdict.action).toBe("warn_agent");
    expect(verdict.message).toContain("cycling between repeated tool actions");
    expect(verdict.suggestion).toContain("element [8]");
  });

  it("does not report a cycle for recorded snapshots that only share the old 160-char prefix", () => {
    expect(SIGNED_IN_EMPTY_EMAIL).not.toBe(SIGNED_IN_FILLED_EMAIL);
    expect(SIGNED_IN_EMPTY_EMAIL.trim().slice(0, 160)).toBe(SIGNED_IN_FILLED_EMAIL.trim().slice(0, 160));

    const beforeSig = computeResultSignature([asResult(SNAPSHOT, SIGNED_IN_EMPTY_EMAIL, "a")]);
    const afterSig = computeResultSignature([asResult(SNAPSHOT, SIGNED_IN_FILLED_EMAIL, "b")]);
    expect(beforeSig).not.toBe(afterSig);

    const prefixSignature = (value: string) => "control_chrome_cdp:OK:" + value.trim().slice(0, 160);
    const snapshotKey = buildCallKey([{ ...SNAPSHOT, id: "k1" }]);
    const readKey = buildCallKey([{ ...READ_PAGE, id: "k2" }]);
    const entry = (callKey: string, value: string, resultSig: string) => ({
      callKey,
      toolNames: ["control_chrome_cdp"],
      resultSig,
      isMutating: false,
    });

    // Period-2 alternation where the snapshot content changed past the prefix:
    // prefix fingerprint -> all snapshots look identical -> false cycle.
    // Full-payload hash -> the changed snapshot breaks the cycle -> no warning.
    const history = (sigOf: (value: string) => string) => [
      entry(snapshotKey, SIGNED_IN_EMPTY_EMAIL, sigOf(SIGNED_IN_EMPTY_EMAIL)),
      entry(readKey, "read_page output", sigOf("read_page output")),
      entry(snapshotKey, SIGNED_IN_FILLED_EMAIL, sigOf(SIGNED_IN_FILLED_EMAIL)),
      entry(readKey, "read_page output", sigOf("read_page output")),
      entry(snapshotKey, SIGNED_IN_EMPTY_EMAIL, sigOf(SIGNED_IN_EMPTY_EMAIL)),
    ];

    expect(detectCycle(history(prefixSignature), 3, 5)).not.toBeNull();
    const hashSignature = (value: string) =>
      computeResultSignature([asResult(SNAPSHOT, value, "h")]);
    expect(detectCycle(history(hashSignature), 3, 5)).toBeNull();
  });

  it("extracts the first filePaths element instead of '[' for batch reads", () => {
    const key = buildCallKey([
      { id: "x", name: "read", args: { filePaths: ["src/core/advisor.ts", "src/core/advisorHelpers.ts"] } },
    ]);
    expect(extractCycleTargetDetails([key])).toBe("file 'advisor.ts'");
  });
});
