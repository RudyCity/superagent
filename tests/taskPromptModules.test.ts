import { describe, expect, it, vi } from "vitest";

vi.mock("../src/core/tools/helpers.js", () => ({
  resolveWindowsShell: () => ({ isBash: false, shellPath: "powershell.exe" }),
}));

import { getSystemPrompt } from "../src/core/config/base.js";
import {
  SUBAGENT_SYSTEM_PROMPTS,
} from "../src/core/prompts.js";
import {
  BROWSER_TRANSPORT_RULE, BROWSER_TASK_GUIDANCE, PDF_TASK_GUIDANCE, PLUGIN_AUTHORING_GUIDANCE,
  VISION_TASK_GUIDANCE, taskPromptModules,
} from "../src/core/agent/TaskPromptModules.js";
import { VISION_TO_CODE_RULE } from "../src/core/promptRules.js";

describe("context-sensitive SuperAgent prompt optimization", () => {
  it("keeps safe cross-domain invariants but avoids unconditional PDF overhead", () => {
    const prompts = [
      getSystemPrompt(),
      SUBAGENT_SYSTEM_PROMPTS.coder,
    ];
    for (const prompt of prompts) {
      expect(prompt).toContain("PROJECT_COMPLETION_SUMMARY");
      expect(prompt).not.toContain("PDF_SIGNING:");
      expect(prompt).not.toContain("PDF_MUTATIONS:");
    }
    expect(BROWSER_TRANSPORT_RULE).toContain("transport:'delegate'");
    expect(BROWSER_TRANSPORT_RULE).toContain("transport:'managed'");
    expect(getSystemPrompt()).toContain(BROWSER_TRANSPORT_RULE);
  });

  it("inserts PDF instructions for Indonesian and English PDF requests only", () => {
    expect(taskPromptModules("Edit teks dan nama fakultas pada file .pdf")).toContain(PDF_TASK_GUIDANCE);
    expect(taskPromptModules("Run OCR on this scanned PDF")).toContain("PDF_SIGNING");
    expect(taskPromptModules("Tolong ringkas email untuk kolega")).toBe("");
    expect(taskPromptModules("bantu perbaiki TypeScript")).toBe("");
    expect(taskPromptModules("tolong jelaskan kopi french press")).toBe("");
  });

  it("routes existing Chrome through Delegate without automatically launching managed Chrome", () => {
    const prompt = taskPromptModules("akses CDP via Delegate");
    expect(prompt).toContain(BROWSER_TASK_GUIDANCE);
    expect(prompt).toContain("transport:'delegate'");
    expect(prompt).toContain("transport:'managed'");
    expect(prompt).toContain("Do not auto-launch a new Chrome debug profile");
    expect(prompt).toContain("CHATGPT_DELEGATE_ROUTING");
    expect(prompt).toContain("delegate.configure_chat");
    expect(prompt).toContain("delegate.run_until_done");
    expect(prompt).toContain("applied_model/applied_effort");
    expect(prompt).toContain("Never reuse a requestId after changing message/model/effort");
    expect(prompt).not.toContain(PDF_TASK_GUIDANCE);
    expect(SUBAGENT_SYSTEM_PROMPTS["chrome-agent"]).toContain("transport:'delegate'");
    expect(SUBAGENT_SYSTEM_PROMPTS["chrome-agent"]).toContain("CHATGPT_DELEGATE");
    expect(taskPromptModules("set ChatGPT model GPT-5.6 reasoning effort high"))
      .toContain("CHATGPT_MODEL_EFFORT");
  });

  it("loads relevant module on an explicit continuation, not stale unrelated requests", () => {
    expect(taskPromptModules("lanjut", {
      continuationContext: "Tolong edit PDF peminjaman ruang",
    })).toContain(PDF_TASK_GUIDANCE);
    expect(taskPromptModules("lanjut", {
      continuationContext: "Tolong cek Chrome melalui Delegate",
    })).toContain(BROWSER_TASK_GUIDANCE);
    expect(taskPromptModules("Buat daftar belanja kopi", {
      continuationContext: "Cek PDF sebelumnya",
    })).toBe("");
    expect(taskPromptModules("lanjut", { goal: "Audit Chrome CDP" })).toContain(BROWSER_TASK_GUIDANCE);
  });

  it("loads plugin authoring guidance only for plugin creation requests", () => {
    // Indonesian and English creation requests both route to the authoring module.
    expect(taskPromptModules("tolong buatkan plugin buat deploy wp-cli")).toContain(PLUGIN_AUTHORING_GUIDANCE);
    expect(taskPromptModules("buat plugin baru dengan command /sync")).toContain(PLUGIN_AUTHORING_GUIDANCE);
    expect(taskPromptModules("create a SuperAgent plugin that adds a lint tool")).toContain(PLUGIN_AUTHORING_GUIDANCE);
    expect(taskPromptModules("make a new plugin with prompt guidance")).toContain(PLUGIN_AUTHORING_GUIDANCE);
    expect(taskPromptModules("lanjut", { continuationContext: "bikin plugin notifikasi" }))
      .toContain(PLUGIN_AUTHORING_GUIDANCE);
    // Authoring tools are primary-only; subagents must not be told to call them.
    expect(taskPromptModules("buatkan plugin", { tier: "subagent" })).not.toContain(PLUGIN_AUTHORING_GUIDANCE);

    // The guidance must push the staged authoring flow, then direct activation.
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("plugin_scaffold");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("plugins/.staging/");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("plugin_validate");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("plugin_test");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("plugin_diff");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("plugin_enable");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("same session");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("/plugin disable");
    expect(PLUGIN_AUTHORING_GUIDANCE).toContain("superagent.plugin/2");

    // Consumer installs, generic plugin chatter, and unrelated tasks stay clean.
    expect(taskPromptModules("install plugin Slack di Chrome")).not.toContain(PLUGIN_AUTHORING_GUIDANCE);
    expect(taskPromptModules("pasang plugin VS Code")).not.toContain(PLUGIN_AUTHORING_GUIDANCE);
    expect(taskPromptModules("tolong jelaskan arsitektur plugin Slack")).not.toContain(PLUGIN_AUTHORING_GUIDANCE);
    expect(taskPromptModules("bantu perbaiki TypeScript")).toBe("");
  });

  it("routes screenshot-to-code guidance only for design-image coding requests", () => {
    // The primary base prompt always carries the short rule.
    expect(getSystemPrompt()).toContain(VISION_TO_CODE_RULE);

    // English and Indonesian requests that ask for code from a design image.
    expect(taskPromptModules("build a React component from this screenshot")).toContain(VISION_TASK_GUIDANCE);
    expect(taskPromptModules("bikin komponen react dari screenshot ini")).toContain(VISION_TASK_GUIDANCE);
    expect(taskPromptModules("convert mockup.png to a landing page")).toContain(VISION_TASK_GUIDANCE);
    expect(taskPromptModules("pakai vision_to_code untuk mock.png")).toContain(VISION_TASK_GUIDANCE);
    expect(taskPromptModules("lanjut", { continuationContext: "buat halaman dari screenshot" }))
      .toContain(VISION_TASK_GUIDANCE);

    // Not a coding request, not this module.
    expect(taskPromptModules("kompres screenshot ini jadi webp")).not.toContain(VISION_TASK_GUIDANCE);
    expect(taskPromptModules("jelaskan isi screenshot ini")).not.toContain(VISION_TASK_GUIDANCE);
    expect(taskPromptModules("bantu perbaiki TypeScript")).not.toContain(VISION_TASK_GUIDANCE);
    // Subagents do not own the vision tool.
    expect(taskPromptModules("buat komponen dari screenshot", { tier: "subagent" }))
      .not.toContain(VISION_TASK_GUIDANCE);

    // The module must carry the evidence gates an agent needs, not just a tool name.
    expect(VISION_TASK_GUIDANCE).toContain("theme.css");
    expect(VISION_TASK_GUIDANCE).toContain("AUDIT GATE");
    expect(VISION_TASK_GUIDANCE).toContain("FIDELITY GATE");
    expect(VISION_TASK_GUIDANCE).toContain("outputPath");
    expect(VISION_TASK_GUIDANCE).toContain("imagePaths");
    expect(VISION_TASK_GUIDANCE).toContain("Never say \"identical\" or \"pixel-perfect\"");
    expect(VISION_TO_CODE_RULE).toContain("vision_to_code");
  });

  it("preserves permission, scope, and destructive-change guards", () => {
    const base = getSystemPrompt();
    expect(base).toContain("NO_AUTO_COMMIT");
    expect(base).toContain("SECURITY:");
    expect(PDF_TASK_GUIDANCE).toContain("Read permission is not write permission");
    expect(BROWSER_TASK_GUIDANCE).toContain("never disable security");
  });
});
