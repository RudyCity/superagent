/**
 * Conversation kernel prompt registry (P1).
 *
 * Single authority for every pending prompt lifetime. Permission, question and
 * plan prompts are registered here, resolve exactly once, expire fail-closed,
 * and notify the channel observer on settle. HTTP routes validate transport
 * input only: they own no prompt map and no second TTL, so a stale card can
 * never be answered against a dead turn.
 */
import { PromptBroker } from "./promptBroker.js";
import { safelyNotify, type ConversationObserver, type PromptKind, type PromptRef } from "./observers.js";

export type PermissionDecision = boolean | "session";
/** Answer payload accepted from a question prompt; null means no answer. */
export type QuestionAnswer = string | string[] | null;

export interface PlanPromptDecision {
  approved: boolean;
  feedback?: string;
}

/** Prompt lifetimes are policy, not a transport detail. */
export const PROMPT_TTL_MS = {
  permission: 5 * 60_000,
  question: 5 * 60_000,
  plan: 10 * 60_000,
} as const;

const PLAN_EXPIRED: PlanPromptDecision = {
  approved: false, feedback: "The plan request expired without a decision.",
};
const PLAN_ABORTED: PlanPromptDecision = {
  approved: false, feedback: "Run aborted before the plan was reviewed.",
};
const PLAN_NO_SESSION: PlanPromptDecision = {
  approved: false, feedback: "No active chat session can approve this plan.",
};

interface PromptRegistration {
  ownerAgent?: unknown;
  sessionId?: string;
  workspace: string;
}

export interface PromptRegistryOptions {
  emit: (event: Record<string, unknown>) => void;
  observer?: ConversationObserver;
  permissionTtlMs?: number;
  questionTtlMs?: number;
  planTtlMs?: number;
}

export class PromptRegistry {
  private readonly permissions: PromptBroker<PermissionDecision>;
  private readonly questions: PromptBroker<QuestionAnswer>;
  private readonly plans: PromptBroker<PlanPromptDecision>;
  private readonly emit: (event: Record<string, unknown>) => void;
  private readonly ttl: { permission: number; question: number; plan: number };

  /** Swappable at host bootstrap (server/tests) without rebuilding prompts. */
  observer?: ConversationObserver;

  constructor(options: PromptRegistryOptions) {
    this.emit = options.emit;
    this.observer = options.observer;
    this.ttl = {
      permission: options.permissionTtlMs ?? PROMPT_TTL_MS.permission,
      question: options.questionTtlMs ?? PROMPT_TTL_MS.question,
      plan: options.planTtlMs ?? PROMPT_TTL_MS.plan,
    };
    this.permissions = new PromptBroker<PermissionDecision>(false, {
      onExpire: (id, entry) => {
        this.notify(id, entry, "permission", "expired");
        this.emit({ type: "permission_expired", permissionId: id, sessionId: entry.sessionId, workspace: entry.workspace });
      },
    });
    this.questions = new PromptBroker<QuestionAnswer>(null, {
      onExpire: (id, entry) => {
        this.notify(id, entry, "question", "expired");
        this.emit({ type: "question_expired", questionId: id, sessionId: entry.sessionId, workspace: entry.workspace });
      },
    });
    this.plans = new PromptBroker<PlanPromptDecision>(PLAN_EXPIRED, {
      onExpire: (id, entry) => {
        this.notify(id, entry, "plan", "expired");
        this.emit({ type: "plan_expired", planId: id, sessionId: entry.sessionId, workspace: entry.workspace });
      },
    });
  }

  // â”€â”€ Requests â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  requestPermission(input: PromptRegistration & {
    permissionId: string;
    toolCall: unknown;
    description: string;
  }): Promise<PermissionDecision> {
    return new Promise<PermissionDecision>((resolve) => {
      const ref = this.ref("permission", input.permissionId, input);
      this.permissions.add(input.permissionId, {
        resolve, ownerAgent: input.ownerAgent, sessionId: input.sessionId, workspace: input.workspace,
      }, this.ttl.permission);
      safelyNotify(this.observer, "onPromptOpened", ref);
      this.emit({
        type: "permission_required",
        permissionId: input.permissionId,
        toolCall: input.toolCall,
        description: input.description,
        sessionId: input.sessionId,
        workspace: input.workspace,
      });
    });
  }

  requestQuestion(input: PromptRegistration & {
    questionId: string;
    question: unknown;
    options: string[] | undefined;
    isMultiSelect: boolean | undefined;
    initialCheckedIndices: number[] | undefined;
    inputType: string | undefined;
  }): Promise<QuestionAnswer> {
    // A question with no owning session has no requester to answer it.
    if (!input.sessionId) return Promise.resolve(null);
    return new Promise<QuestionAnswer>((resolve) => {
      const ref = this.ref("question", input.questionId, input);
      this.questions.add(input.questionId, {
        resolve, ownerAgent: input.ownerAgent, sessionId: input.sessionId, workspace: input.workspace,
      }, this.ttl.question);
      safelyNotify(this.observer, "onPromptOpened", ref);
      this.emit({
        type: "question_required",
        questionId: input.questionId,
        question: input.question,
        options: input.options,
        isMultiSelect: input.isMultiSelect,
        initialCheckedIndices: input.initialCheckedIndices,
        inputType: input.inputType,
        sessionId: input.sessionId,
        workspace: input.workspace,
      });
    });
  }

  requestPlan(input: PromptRegistration & {
    planId: string;
    plan: string;
    title?: string;
  }): Promise<PlanPromptDecision> {
    if (!input.sessionId) return Promise.resolve(PLAN_NO_SESSION);
    return new Promise<PlanPromptDecision>((resolve) => {
      const ref = this.ref("plan", input.planId, input);
      this.plans.add(input.planId, {
        resolve, ownerAgent: input.ownerAgent, sessionId: input.sessionId, workspace: input.workspace,
      }, this.ttl.plan);
      safelyNotify(this.observer, "onPromptOpened", ref);
      this.emit({
        type: "plan_required",
        planId: input.planId,
        plan: input.plan,
        title: input.title,
        planState: "PLANNING_PENDING",
        sessionId: input.sessionId,
        workspace: input.workspace,
      });
    });
  }

  // â”€â”€ Decisions â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  getPermission(id: string) { return this.permissions.get(id); }
  getQuestion(id: string) { return this.questions.get(id); }
  getPlan(id: string) { return this.plans.get(id); }
  hasPlan(id: string) { return this.plans.has(id); }

  resolvePermission(id: string, decision: PermissionDecision): boolean {
    const entry = this.permissions.get(id);
    if (!entry || !this.permissions.resolve(id, decision)) return false;
    this.notify(id, entry, "permission", "decided", { permissionDecision: decision });
    return true;
  }

  resolveQuestion(id: string, answer: QuestionAnswer): boolean {
    const entry = this.questions.get(id);
    if (!entry || !this.questions.resolve(id, answer)) return false;
    this.notify(id, entry, "question", "decided");
    return true;
  }

  resolvePlan(id: string, decision: PlanPromptDecision): boolean {
    const entry = this.plans.get(id);
    if (!entry || !this.plans.resolve(id, decision)) return false;
    this.notify(id, entry, "plan", "decided", { planApproved: decision.approved });
    return true;
  }

  // â”€â”€ Inspection and settlement â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

  hasPendingForSession(sessionId: string): boolean {
    return [...this.permissions.values(), ...this.questions.values()]
      .some(entry => entry.sessionId === sessionId);
  }

  pendingPlanIds(sessionId: string): string[] {
    return this.plans.entries()
      .filter(([, entry]) => entry.sessionId === sessionId)
      .map(([id]) => id);
  }

  counts(): { permission: number; question: number; plan: number } {
    return {
      permission: this.permissions.size,
      question: this.questions.size,
      plan: this.plans.size,
    };
  }

  /**
   * Settle every prompt owned by a session (or one of its nested agents) when
   * its run is aborted. Nothing is emitted: the abort path publishes its own
   * terminal `chat_turn_status`, and clients must never read this as a decision.
   */
  cancelForSession(sessionId: string, ownedAgents?: ReadonlySet<unknown>): number {
    const isOwned = (entry: PromptRegistration) => entry.sessionId === sessionId ||
      (!!ownedAgents && !!entry.ownerAgent && ownedAgents.has(entry.ownerAgent));
    return this.settleOwned(isOwned, PLAN_ABORTED);
  }

  /** Settle every prompt in the process (global abort / shutdown). */
  cancelAll(): number {
    return this.settleOwned(() => true, PLAN_ABORTED);
  }

  private settleOwned(predicate: (entry: PromptRegistration) => boolean, planValue: PlanPromptDecision): number {
    let settled = 0;
    const settle = <T>(broker: PromptBroker<T>, kind: PromptKind, value: T) => {
      for (const [id, entry] of broker.entries()) {
        if (!predicate(entry)) continue;
        if (!broker.resolve(id, value)) continue;
        this.notify(id, entry, kind, "cancelled");
        settled += 1;
      }
    };
    settle(this.permissions, "permission", false);
    settle(this.questions, "question", null);
    settle(this.plans, "plan", planValue);
    return settled;
  }

  private ref(kind: PromptKind, promptId: string, meta: PromptRegistration): PromptRef {
    return { kind, promptId, sessionId: meta.sessionId, workspace: meta.workspace, ownerAgent: meta.ownerAgent };
  }

  private notify(
    id: string,
    entry: PromptRegistration,
    kind: PromptKind,
    outcome: "decided" | "expired" | "cancelled",
    detail?: { permissionDecision?: PermissionDecision; planApproved?: boolean },
  ): void {
    safelyNotify(this.observer, "onPromptResolved", this.ref(kind, id, entry), outcome, detail);
  }
}
