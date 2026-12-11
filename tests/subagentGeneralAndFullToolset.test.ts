import { describe, it, expect, beforeAll } from "vitest";
import {
  resolveSubagentToolset,
  resolveBaseTypeFromTypeName,
  resolveToolsetByName,
  getFullSubagentToolset,
  subagentToolsets,
  superagentToolset,
  defaultSubagentToolset,
} from "../src/core/tools/toolsets.js";
import { SUBAGENT_SYSTEM_PROMPTS } from "../src/core/prompts.js";
import { subagentInheritsAmbientYolo } from "../src/core/tools/subagentYoloPolicy.js";
import { subagentTypes } from "../src/core/tools/state.js";
import { invokeSubagentTool } from "../src/core/tools/subagentTools.js";
import { bootstrapSubagentTypes } from "../src/core/tools/index.js";

/**
 * Regression tests for the `general` and `full` subagent toolsets.
 *
 * Before this change `general` had no entry in `subagentToolsets` and no
 * keyword match in `resolveBaseTypeFromTypeName`, so it silently fell through
 * to `defaultSubagentToolset` (19 tools) — the weakest member of the roster.
 * `full` did not exist at all, so there was no way to opt a worker into the
 * primary agent's tool surface.
 */

const names = (tools: Array<{ name: string }>) => new Set(tools.map((t) => t.name));

const FORBIDDEN = [
  // orchestration / lead
  "invoke_subagent",
  "manage_subagents",
  "define_subagent",
  "switch_mode",
  "synthesize_skill",
  "team_create",
  "team_close",
  // shared-runtime lifecycle
  "manage_core",
  "manage_mcp",
  // memory writes / curation (audit M4/M5). save_shared_memory is NOT here:
  // curated subagent toolsets grant it, but its runtime guard binds subagent
  // writes to team scope inside the active team (see memoryWriteTierGuard).
  "rmemory_save",
  "rmemory_conversation_add",
  "rmemory_revise",
  "rmemory_review",
  "rmemory_retention_review",
  "rmemory_task_summary",
];

describe("general toolset", () => {
  it("is registered and no longer falls back to the bare default", () => {
    expect(subagentToolsets.general).toBeDefined();
    expect(subagentToolsets.general.length).toBeGreaterThan(defaultSubagentToolset.length);
  });

  it("can actually do the work its system prompt promises", () => {
    // The `general` prompt says "Edits outside assigned files BLOCKED" (so
    // in-scope edits are allowed) and carries POST_CHANGE_INTEGRITY +
    // NON_LINEAR_DEBUG, which require running builds and tests.
    const resolved = names(resolveSubagentToolset("general"));
    expect(resolved.has("write_to_file")).toBe(true);
    expect(resolved.has("replace_file_content")).toBe(true);
    expect(resolved.has("bash")).toBe(true);
  });

  it("is a copy of coder, not a shared array reference", () => {
    // The dynamic-plugin loader pushes into every array in `subagentToolsets`.
    // A shared reference would append each plugin tool twice.
    expect(subagentToolsets.general).not.toBe(subagentToolsets.coder);
    expect([...names(subagentToolsets.general)].sort()).toEqual(
      [...names(subagentToolsets.coder)].sort()
    );
  });

  it("never carries memory-write or orchestration tools", () => {
    const resolved = names(resolveSubagentToolset("general"));
    for (const tool of FORBIDDEN) {
      expect(resolved.has(tool), `general must not include ${tool}`).toBe(false);
    }
  });
});

describe("capability vs approval posture", () => {
  it("keeps general on the normal approval path (no ambient YOLO)", () => {
    // Pinned by tests/subagentYoloPolicy.test.ts. This is an APPROVAL gate, not
    // a capability limit — do not strip tools to "enforce" it.
    expect(subagentInheritsAmbientYolo("general")).toBe(false);
  });

  it("proves the two axes are independent", () => {
    // docs-writer has write tools but no ambient YOLO; data-analyst has a shell
    // but no ambient YOLO. So `yolo === false` must never be read as
    // "read-only", which is exactly the mistake that would strip `general`.
    const docsWriter = names(subagentToolsets["docs-writer"]);
    const dataAnalyst = names(subagentToolsets["data-analyst"]);
    expect(docsWriter.has("write_to_file")).toBe(true);
    expect(subagentInheritsAmbientYolo("docs-writer")).toBe(false);
    expect(dataAnalyst.has("bash")).toBe(true);
    expect(subagentInheritsAmbientYolo("data-analyst")).toBe(false);
  });
});

describe("full toolset", () => {
  it("is NOT a key of subagentToolsets", () => {
    // Regression: registering `full` there made it a valid *base type* via
    // resolveBaseTypeFromTypeName, so the spawn path paired 107 tools (shell +
    // write) with the read-only `researcher` prompt. It must stay out.
    expect("full" in subagentToolsets).toBe(false);
    expect(subagentToolsets.full).toBeUndefined();
  });

  it("is not a base type and not reachable by typeName", () => {
    expect(resolveBaseTypeFromTypeName("full")).not.toBe("full");
    const resolved = names(resolveSubagentToolset("full"));
    expect(resolved.size).toBeLessThan(getFullSubagentToolset().length);
  });

  it("is larger than every curated toolset", () => {
    const full = getFullSubagentToolset();
    for (const [tier, tools] of Object.entries(subagentToolsets)) {
      expect(full.length, `full should be at least as large as ${tier}`).toBeGreaterThanOrEqual(
        tools.length
      );
    }
  });

  it("is a strict subset of the primary agent toolset", () => {
    const main = names(superagentToolset);
    for (const tool of names(getFullSubagentToolset())) {
      expect(main.has(tool), `full must not invent tool ${tool}`).toBe(true);
    }
  });

  it("excludes every forbidden tool", () => {
    const full = names(getFullSubagentToolset());
    for (const tool of FORBIDDEN) {
      expect(full.has(tool), `full must not include ${tool}`).toBe(false);
    }
  });

  it("is a superset of the curated coder toolset", () => {
    // Guards the hierarchy: opting into `full` must never lose a tool that
    // `coder` already grants (e.g. kill_process / free_port).
    // Exception: `request_parent_approval` is an escalation channel, not a
    // capability tool. `full` deliberately excludes it (it already carries
    // shell+write, so there is nothing to escalate for) and it must stay out
    // of the primary toolset, which the strict-subset test above enforces.
    const full = names(getFullSubagentToolset());
    expect(full.has("request_parent_approval")).toBe(false);
    for (const tool of names(subagentToolsets.coder)) {
      if (tool === "request_parent_approval") continue;
      expect(full.has(tool), `full must include coder tool ${tool}`).toBe(true);
    }
  });

  it("is reachable through the explicit toolset option", () => {
    const resolved = names(resolveSubagentToolset("some-worker", { toolset: "full" }));
    expect(resolved.size).toBe(getFullSubagentToolset().length);
    expect(resolved.has("write_to_file")).toBe(true);
    expect(resolved.has("invoke_subagent")).toBe(false);
  });

  it("is never produced by the keyword heuristics", () => {
    for (const typeName of ["full-stack", "fullstack", "generalist", "worker", "everything"]) {
      const resolved = names(resolveSubagentToolset(typeName));
      expect(
        resolved.size,
        `"${typeName}" must not resolve to the full toolset`
      ).toBeLessThan(getFullSubagentToolset().length);
    }
  });
});

describe("explicit option precedence", () => {
  it("does not let enableWriteTools downgrade an explicit toolset", () => {
    // Regression: the old order returned `coder` first, so
    // { toolset: "full", enableWriteTools: true } silently dropped 107 -> 53.
    const full = getFullSubagentToolset().length;
    expect(resolveSubagentToolset("w", { toolset: "full" }).length).toBe(full);
    expect(
      resolveSubagentToolset("w", { toolset: "full", enableWriteTools: true }).length
    ).toBe(full);
  });

  it("still honours enableWriteTools on its own", () => {
    const resolved = names(resolveSubagentToolset("w", { enableWriteTools: true }));
    expect(resolved.has("write_to_file")).toBe(true);
  });

  it("serves full through baseType as well", () => {
    expect(resolveSubagentToolset("w", { baseType: "full" }).length).toBe(
      getFullSubagentToolset().length
    );
  });
});

describe("registry drift matrix", () => {
  // This is the test that would have caught the `full` regression on its own.
  //
  // The registered types are read from the LIVE registry, not a hardcoded list.
  // A hardcoded list silently rots: adding a type to `registerSubagentType`
  // would not be covered, and the test would keep passing while the new type
  // drifted. `bootstrapSubagentTypes()` is the same call production makes.
  beforeAll(async () => {
    await bootstrapSubagentTypes();
  });

  const registeredNames = () => [...subagentTypes.keys()];

  it("registers a non-trivial set of types", () => {
    // Guards against the registry silently emptying, which would make every
    // assertion below vacuously true.
    expect(registeredNames().length).toBeGreaterThanOrEqual(13);
  });

  it("gives every registered type a system prompt", () => {
    for (const typeName of registeredNames()) {
      expect(
        SUBAGENT_SYSTEM_PROMPTS[typeName],
        `registered type "${typeName}" has no system prompt`
      ).toBeTruthy();
    }
  });

  it("gives every registered type its OWN prompt, not a borrowed one", () => {
    // `architect` has a 5.8k prompt of its own; borrowing `researcher`'s would
    // silently discard it. This is the check that catches that class of drift.
    for (const [typeName, def] of subagentTypes) {
      const own = SUBAGENT_SYSTEM_PROMPTS[typeName];
      if (!own) continue;
      expect(
        def.systemPrompt,
        `registered type "${typeName}" is not using its own prompt`
      ).toBe(own);
    }
  });

  it("keeps every subagentToolsets key a real registered type", () => {
    // A stray key becomes a valid base type and can be paired with the wrong
    // prompt. `full` was exactly that bug.
    const names = registeredNames();
    for (const key of Object.keys(subagentToolsets)) {
      expect(names, `toolset key "${key}" is not a registered subagent type`).toContain(key);
    }
  });

  it("resolves every registered type to a non-empty toolset", () => {
    for (const [typeName, def] of subagentTypes) {
      const resolved = resolveSubagentToolset(typeName, {
        toolset: def.toolset,
        baseType: def.baseType,
        enableWriteTools: def.enableWriteTools,
      });
      expect(
        resolved.length,
        `registered type "${typeName}" resolved to an empty toolset`
      ).toBeGreaterThan(0);
    }
  });

  it("declares only toolset names that actually resolve", () => {
    // A typo like `toolset: "codr"` silently falls through to the heuristic
    // and the type keeps working — with the wrong tools. This catches that.
    for (const [typeName, def] of subagentTypes) {
      if (!def.toolset) continue;
      expect(
        resolveToolsetByName(def.toolset),
        `registered type "${typeName}" declares unknown toolset "${def.toolset}"`
      ).toBeDefined();
    }
  });

  it("declares only baseTypes that actually resolve", () => {
    for (const [typeName, def] of subagentTypes) {
      if (!def.baseType) continue;
      expect(
        resolveToolsetByName(def.baseType),
        `registered type "${typeName}" declares unknown baseType "${def.baseType}"`
      ).toBeDefined();
    }
  });

  it("agrees with the spawn path on the fallback for unknown names", () => {
    // The spawn path used to fall back to `researcher` (38) while the resolver
    // returned `defaultSubagentToolset` (19): one name, two answers.
    const unknown = "definitely-not-a-real-type";
    expect(resolveBaseTypeFromTypeName(unknown)).toBeUndefined();
    expect(resolveSubagentToolset(unknown)).toBe(defaultSubagentToolset);
  });
});

/**
 * End-to-end tests through the REAL spawn path.
 *
 * Every other assertion in this file reasons about `resolveSubagentToolset` and
 * `resolveBaseTypeFromTypeName` directly. That is how the `full` regression
 * survived a green suite: the tests agreed with a hand-written replica of
 * `subagentTools.ts:400-417` while production did something else. These tests
 * call `invokeSubagentTool` and inspect the object production actually stores
 * in `subagentTypes`, so a drift in the spawn path fails here.
 */
describe("spawn path end-to-end", () => {
  const spawn = async (args: Record<string, unknown>) => {
    const res = await invokeSubagentTool.execute(
      {
        role: "verification worker",
        prompt: "noop",
        wait: false,
        mode: "background",
        ...args,
      } as never,
      process.cwd()
    );
    return String(res);
  };

  it("pairs toolset:'full' with a non-read-only prompt", async () => {
    // The regression: 107 tools (shell + write) were paired with the read-only
    // `researcher` prompt because no `full` prompt exists.
    const res = await spawn({ typeName: "e2e-full-worker", toolset: "full" });
    expect(res).toContain("Invoked subagent");

    const registered = subagentTypes.get("e2e-full-worker");
    expect(registered).toBeDefined();
    expect(registered?.toolset).toBe("full");
    expect(registered?.systemPrompt).not.toBe(SUBAGENT_SYSTEM_PROMPTS.researcher);
    expect(registered?.systemPrompt).toBe(SUBAGENT_SYSTEM_PROMPTS.coder);
    expect(registered?.enableWriteTools).toBe(true);
  });

  it("never registers 'full' as a base type", async () => {
    await spawn({ typeName: "e2e-full-worker-2", toolset: "full" });
    const registered = subagentTypes.get("e2e-full-worker-2");
    // `baseType` is what resolveBaseTypeFromTypeName would return; it must not
    // become a registry key that other lookups can stumble onto.
    expect("full" in subagentToolsets).toBe(false);
    expect(registered?.toolset).toBe("full");
  });

  it("gives an unknown type the read-only default, not researcher", async () => {
    // One name, one answer: the spawn path used to fall back to `researcher`
    // (38 tools) while the resolver returned `defaultSubagentToolset` (19).
    const res = await spawn({ typeName: "e2e-unknown-worker" });
    expect(res).toContain("Invoked subagent");

    const registered = subagentTypes.get("e2e-unknown-worker");
    expect(registered).toBeDefined();
    // The decisive assertion: the spawn path must NOT invent a base type for an
    // unknown name. Asserting only the prompt missed this — `researcher` and the
    // default fallback share the same prompt, so a `|| "researcher"` regression
    // stayed green while the toolset silently grew from 19 to 38 tools.
    expect(registered?.toolset).toBeUndefined();
    expect(registered?.baseType).toBeUndefined();
    expect(registered?.systemPrompt).toBe(SUBAGENT_SYSTEM_PROMPTS.researcher);
    expect(registered?.enableWriteTools).toBe(false);
    expect(resolveSubagentToolset("e2e-unknown-worker")).toBe(defaultSubagentToolset);
  });

  it("derives enableWriteTools from the toolset, not the name", async () => {
    // `general` has write tools but is not literally named "coder"; the old
    // `inferredBase === "coder"` check mislabelled it as read-only.
    await spawn({ typeName: "e2e-general-worker", toolset: "general" });
    const registered = subagentTypes.get("e2e-general-worker");
    expect(registered?.enableWriteTools).toBe(true);
    expect(registered?.systemPrompt).not.toBe(SUBAGENT_SYSTEM_PROMPTS.researcher);
  });
});
