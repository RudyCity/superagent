import type { Tool } from "./types.js";

/**
 * The only way an agent asks a human to approve a plan. It never mutates files:
 * it blocks until the client answers through `POST /api/plan/respond`.
 */
export const presentPlanTool: Tool = {
  name: "present_plan",
  description:
    "Present an implementation plan and wait for explicit approval before editing files. " +
    "Use this whenever the active mode is plan (design/architecture/refactor requests) or before a " +
    "multi-file change the user has not yet authorised. The call blocks until the user approves or rejects.",
  parameters: {
    type: "object",
    properties: {
      plan: {
        type: "string",
        description: "The complete plan in markdown: goal, constraints, affected files/interfaces, ordered steps, verification.",
      },
      title: { type: "string", description: "Short plan title (optional)." },
    },
    required: ["plan"],
  },
  async execute(args) {
    const plan = typeof args.plan === "string" ? args.plan.trim() : "";
    if (!plan) return "Error: 'plan' is required.";
    if (plan.length > 60_000) return "Error: plan is too long (limit 60,000 characters).";

    const { getActivePlanHandler } = await import("./state.js");
    const handler = getActivePlanHandler();
    if (!handler) {
      return "Error: plan approval needs an interactive client. No plan handler is registered.";
    }

    const { agentLocalStorage } = await import("../agentLocalStorage.js");
    const currentAgent = agentLocalStorage.getStore();
    if (currentAgent && (currentAgent as any).tier === "subagent") {
      return "Error: only the primary agent can request plan approval.";
    }

    const title = typeof args.title === "string" ? args.title.trim() : undefined;
    const decision = await handler(plan, title, currentAgent);
    if (decision.approved) return "Plan approved by the user. Proceed with implementation.";
    const feedback = decision.feedback?.trim();
    return feedback
      ? `Plan rejected by the user: ${feedback}\nDo not edit files. Revise the plan and present it again before editing.`
      : "Plan rejected by the user. Do not edit files; revise the plan or ask what to change.";
  },
};
