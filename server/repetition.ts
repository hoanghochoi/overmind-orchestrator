import { z } from "zod";
import type { SeatStore } from "./seat-store.js";

/** A lane names the outcome; changing candidate or agent must not reset its budget. */
export function repetitionKey(
  agentId: string,
  workspaceId: string | null | undefined,
  role: string | null,
  labels: Readonly<Record<string, string>>,
): string {
  const lane = labels["overmind.task.lane"];
  return workspaceId && lane ? `workflow:${JSON.stringify([workspaceId, role, lane])}` : agentId;
}

/** Unresolved failures with the same anti-pattern before the approach must change. */
export const REPEAT_LIMIT = 3;
export const ESCALATED_LABEL = "overmind.repeat.escalated";
const PREFIX = "overmind.repeat.";
const evidenceSchema = z.array(z.object({ turnId: z.string().nullable(), excerpt: z.string() }));
export type RepeatEvidence = z.infer<typeof evidenceSchema>;

export interface Escalation {
  antiPattern: string;
  count: number;
  evidence: RepeatEvidence;
}

function counterKey(antiPattern: string) {
  return `${PREFIX}${antiPattern}`;
}
function evidenceKey(antiPattern: string) {
  return `${PREFIX}${antiPattern}.evidence`;
}
function parseEvidence(text: string | undefined): RepeatEvidence {
  try {
    return evidenceSchema.parse(JSON.parse(text ?? "[]"));
  } catch {
    return [];
  }
}
export function escalatedAntiPatterns(labels: Readonly<Record<string, string>>): string[] {
  return (labels[ESCALATED_LABEL] ?? "").split(",").filter(Boolean);
}

/**
 * Lane budgets survive checkpoints and replacement agents until acceptance or redirect.
 * Legacy agents without a lane keep their consecutive-turn budget.
 */
export class RepetitionTracker {
  constructor(private readonly seats: SeatStore) {}
  private readonly writes = new Map<string, Promise<unknown>>();

  observe(
    agentId: string,
    turnId: string | null,
    found: ReadonlyMap<string, string>,
  ): Promise<Escalation[]> {
    return this.exclusive(agentId, () => this.observeOnce(agentId, turnId, found));
  }

  private exclusive<T>(agentId: string, operation: () => Promise<T>): Promise<T> {
    const pending = (this.writes.get(agentId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(operation);
    this.writes.set(agentId, pending);
    void pending
      .finally(() => {
        if (this.writes.get(agentId) === pending) this.writes.delete(agentId);
      })
      .catch(() => undefined);
    return pending;
  }

  private async observeOnce(
    agentId: string,
    turnId: string | null,
    found: ReadonlyMap<string, string>,
  ): Promise<Escalation[]> {
    const labels = await this.seats.get(agentId);
    const open = new Set(escalatedAntiPatterns(labels));
    const updates: Record<string, string> = {};
    const escalations: Escalation[] = [];
    const tracked = Object.keys(labels)
      .filter(
        (key) => key.startsWith(PREFIX) && key !== ESCALATED_LABEL && !key.endsWith(".evidence"),
      )
      .map((key) => key.slice(PREFIX.length));
    for (const antiPattern of tracked)
      if (!found.has(antiPattern) && !agentId.startsWith("workflow:")) {
        updates[counterKey(antiPattern)] = "";
        updates[evidenceKey(antiPattern)] = "";
        open.delete(antiPattern);
      }
    for (const [antiPattern, excerpt] of found) {
      const previous = parseEvidence(labels[evidenceKey(antiPattern)]);
      if (turnId && previous.some((entry) => entry.turnId === turnId)) continue;
      const count = Number(labels[counterKey(antiPattern)] ?? 0) + 1;
      const evidence = [...previous, { turnId, excerpt: excerpt.slice(-300) }].slice(-REPEAT_LIMIT);
      updates[counterKey(antiPattern)] = String(count);
      updates[evidenceKey(antiPattern)] = JSON.stringify(evidence);
      if (count >= REPEAT_LIMIT && !open.has(antiPattern)) {
        open.add(antiPattern);
        escalations.push({ antiPattern, count, evidence });
      }
    }
    updates[ESCALATED_LABEL] = [...open].join(",");
    await this.seats.merge(agentId, updates);
    return escalations;
  }

  /** A stated new approach closes the escalation and gives it a fresh budget. */
  async redirect(agentId: string): Promise<void> {
    await this.exclusive(agentId, async () => {
      const labels = await this.seats.get(agentId);
      const updates: Record<string, string> = { [ESCALATED_LABEL]: "" };
      for (const antiPattern of escalatedAntiPatterns(labels)) {
        updates[counterKey(antiPattern)] = "";
        updates[evidenceKey(antiPattern)] = "";
      }
      await this.seats.merge(agentId, updates);
    });
  }

  /** Only evidence-backed acceptance clears unresolved failures of a successful lane. */
  async resolve(
    agentId: string,
    workspaceId: string | null | undefined,
    role: string | null,
    labels: Readonly<Record<string, string>>,
  ): Promise<void> {
    const roles = role === "lead" ? ["lead", "peer"] : [role];
    for (const value of roles) {
      const key = repetitionKey(agentId, workspaceId, value, labels);
      await this.exclusive(key, async () => {
        const stored = await this.seats.get(key);
        await this.seats.merge(
          key,
          Object.fromEntries(
            Object.keys(stored)
              .filter(
                (name) => name.startsWith(PREFIX) || name === "overmind.workflow.last_approach",
              )
              .map((name) => [name, ""]),
          ),
        );
      });
    }
  }
}
