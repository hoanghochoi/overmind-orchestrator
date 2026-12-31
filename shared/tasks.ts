export const TASK_STATUSES = [
  "TODO",
  "IN_PROGRESS",
  "BLOCKED",
  "READY_FOR_REVIEW",
  "DUAL_SEAT_REVIEW",
  "WAITING_FOR_HUMAN",
  "DONE",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export interface TaskAgentState {
  status: string;
  activeTurn?: unknown;
  lastUserMessageAt?: string | null;
  labels: Readonly<Record<string, string>>;
  /** Idle but not handed back: a child still works, or it waits on its Supervisor or a dual-seat. */
  awaiting?: boolean;
}

/** Explicit final handback markers, not a mention of an old blocker inside a report. */
export function isBlockedReport(output: string): boolean {
  return (
    /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:BLOCKED|REOPEN_REQUEST|DEPENDENCY_REQUEST|NO[-_]GO)\b/i.test(
      output,
    ) || /^\s*(?:\*\*)?Package-only[^\n]{0,180}\b(?:failed|fail)\b/i.test(output)
  );
}

// Some providers never echo the prompt, so a missing timestamp is recorded as "".
function samePrompt(recorded: string | undefined, current: string | null | undefined): boolean {
  return (recorded ?? "") === (current ?? "");
}

/** A review belongs to one completed turn and the prompt that started it. */
export function reviewableTurn(agent: TaskAgentState): string | null {
  const labels = agent.labels;
  if (
    agent.status !== "idle" ||
    agent.activeTurn ||
    agent.awaiting ||
    labels["overmind.turn.outcome"] !== "completed" ||
    !samePrompt(labels["overmind.turn.message_at"], agent.lastUserMessageAt)
  )
    return null;
  return labels["overmind.turn.id"] || null;
}

export function taskStatus(agent: TaskAgentState): TaskStatus {
  const labels = agent.labels;
  if (agent.status === "running" || agent.activeTurn) return "IN_PROGRESS";
  if (labels["overmind.review.decision"] === "needs_human") return "WAITING_FOR_HUMAN";
  if (agent.awaiting) return "IN_PROGRESS";
  const turnId = reviewableTurn(agent);
  if (turnId) {
    const reviewed =
      labels["overmind.review.turn_id"] === turnId &&
      samePrompt(labels["overmind.review.message_at"], agent.lastUserMessageAt) &&
      Boolean(labels["overmind.review.evidence"]?.trim());
    if (reviewed) {
      if (labels["overmind.review.decision"] === "accepted") return "DONE";
      if (labels["overmind.review.decision"] === "reopened") return "IN_PROGRESS";
    }
    if (labels["overmind.task.status"] === "BLOCKED") return "BLOCKED";
    return "READY_FOR_REVIEW";
  }
  if (agent.lastUserMessageAt && labels["overmind.turn.message_at"] !== agent.lastUserMessageAt)
    return "IN_PROGRESS";
  const status = labels["overmind.task.status"];
  if (status === "BLOCKED" || agent.status === "error") return "BLOCKED";
  if (["DONE", "READY_FOR_REVIEW"].includes(status)) return "READY_FOR_REVIEW";
  if (status === "DUAL_SEAT_REVIEW") return status;
  if (status === "IN_PROGRESS") return "IN_PROGRESS";
  return "TODO";
}
