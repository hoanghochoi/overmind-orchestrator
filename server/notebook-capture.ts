import { createHash } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import type { OvermindAlert } from "../shared/control.js";
import { ANTI_PATTERNS } from "../shared/detection.js";
import {
  CausalNotebook,
  type CausalObservation,
  type NotebookOccurrences,
  type NotebookPrincipal,
} from "./modules/causal_notebook.js";
import { projectRoot } from "./project-history.js";

export async function findNotebookSupervisor(source: PluginHookAgent, paseo: PaseoApi) {
  let id: string | null = source.id;
  const visited = new Set<string>();
  while (id && !visited.has(id) && visited.size < 4) {
    visited.add(id);
    const current = await paseo.agents.ref(id).refresh();
    if (!current || current.agent.archivedAt) break;
    if (current.agent.provider === "overmind-supervisor") return current.agent;
    id = current.agent.labels["paseo.parent-agent-id"] ?? null;
  }
  return null;
}

const TTL = 30 * 60_000;
const FLUSH_DELAY = 30_000;
const MAX_KEYS = 200;
const ALLOWED = new Set([
  ...Object.keys(ANTI_PATTERNS),
  "contract-failure",
  "law-violation",
  "scope-collision",
  "pre-solving-trap",
  "test-shaped-proof",
]);
function qualifies(alert: OvermindAlert, threshold: number) {
  if (!alert.antiPatterns.some((pattern) => ALLOWED.has(pattern))) return false;
  if (alert.patterns.some((pattern) => ["turn-failed", "blocked-handback"].includes(pattern)))
    return false;
  if (["semantic", "hybrid"].includes(alert.tier) && alert.score < Math.max(0.8, threshold))
    return false;
  // An encoder outage may notify the Supervisor, but cannot establish causal confidence.
  return !alert.error && alert.jev?.verdict !== "normal";
}
interface BufferedAlert {
  at: number;
  seen: Set<string>;
  occurrences: NotebookOccurrences;
  observation: CausalObservation;
  principal: NotebookPrincipal;
  notebook: CausalNotebook;
  timer?: ReturnType<typeof setTimeout>;
}

/** Raw alerts are ephemeral; only recurring qualified signals reach durable storage. */
export class NotebookAlertBuffer {
  private readonly alertBuffer = new Map<string, BufferedAlert>();
  private readonly writes = new Set<Promise<unknown>>();
  private disposed = false;

  async capture(
    source: PluginHookAgent,
    turnId: string | null,
    alert: OvermindAlert,
    paseo: PaseoApi,
    stateDirectory: string,
    threshold = 0.8,
  ) {
    if (this.disposed || !source.workspaceId || !qualifies(alert, threshold)) return;
    const supervisor = await findNotebookSupervisor(source, paseo);
    if (!supervisor) return;
    const snapshot = await paseo.agents.ref(source.id).refresh();
    const root = await projectRoot(paseo, source.workspaceId);
    if (this.disposed) return;
    const session = snapshot?.agent.persistence?.sessionId ?? source.id;
    const antiPatterns = [...alert.antiPatterns].sort().join(",");
    const triggerKey =
      "sensor:" +
      createHash("sha256")
        .update(
          JSON.stringify([antiPatterns, alert.excerpt.trim().replace(/\s+/g, " ").toLowerCase()]),
        )
        .digest("hex");
    const key = JSON.stringify([root, source.workspaceId, session, triggerKey]);
    alert.notebookContext = { workspace_id: source.workspaceId, session_id: session, triggerKey };
    this.expire();
    let item = this.alertBuffer.get(key);
    if (!item) {
      if (this.alertBuffer.size >= MAX_KEYS) return;
      item = {
        at: Date.now(),
        seen: new Set(),
        occurrences: { count: 0, ids: [], timestamps: [] },
        principal: { provider: supervisor.provider, agentId: supervisor.id },
        notebook: new CausalNotebook(root, stateDirectory),
        observation: {
          workspace_id: source.workspaceId,
          session_id: session,
          triggerKey,
          observation: `Recurring workflow signal: ${antiPatterns}`.slice(0, 600),
          evidence: [{ kind: "sensor", content: "Sensor signal", metadata: {} }],
          suspected_mechanism:
            "Unconfirmed recurring workflow hypothesis; Supervisor causal review required",
          impact: "Repeated workflow disruption requires causal review",
          recommendation: "- Review the source turns\n- Confirm the cause and product impact",
          protocol_candidate: false,
          anti_pattern: antiPatterns.slice(0, 200),
          alert_id: alert.id,
        },
      };
      this.alertBuffer.set(key, item);
    }
    item.at = Date.now();
    if (item.seen.has(alert.id)) return;
    item.seen.add(alert.id);
    // shortcut: retain the latest 200 deliveries per trigger; add durable IDs if older replay becomes common.
    if (item.seen.size > 200) item.seen.delete(item.seen.values().next().value!);
    item.occurrences.count++;
    item.occurrences.ids = [...item.occurrences.ids, alert.id].slice(-20);
    item.occurrences.timestamps = [...item.occurrences.timestamps, alert.timestamp].slice(-20);
    item.observation.evidence = [
      {
        kind: "sensor",
        content: (alert.excerpt || "Sensor alert")
          .split(/\r?\n/)
          .slice(0, 5)
          .join("\n")
          .slice(0, 300),
        metadata: { agent_id: source.id, turn_id: turnId, tier: alert.tier, score: alert.score },
      },
    ];
    if (item.seen.size >= 2 && !item.timer) {
      // A fixed window coalesces bursts without starving writes under a continuous stream.
      item.timer = setTimeout(() => {
        const pending = this.flushKey(key);
        this.writes.add(pending);
        void pending
          .catch((error: unknown) => {
            console.error("Overmind Notebook flush failed", error);
          })
          .finally(() => this.writes.delete(pending));
      }, FLUSH_DELAY);
      item.timer.unref();
    }
  }

  private expire() {
    for (const [key, item] of this.alertBuffer) {
      if (Date.now() - item.at < TTL || item.timer || item.occurrences.count >= 2) continue;
      this.alertBuffer.delete(key);
    }
  }

  private async flushKey(key: string) {
    const item = this.alertBuffer.get(key);
    if (!item) return;
    clearTimeout(item.timer);
    item.timer = undefined;
    if (!item.occurrences.count || item.seen.size < 2) return;
    const occurrences = item.occurrences;
    item.occurrences = { count: 0, ids: [], timestamps: [] };
    try {
      await item.notebook.write(item.principal, item.observation, { automatic: true, occurrences });
    } catch (error) {
      item.occurrences = {
        count: occurrences.count + item.occurrences.count,
        ids: [...occurrences.ids, ...item.occurrences.ids].slice(-20),
        timestamps: [...occurrences.timestamps, ...item.occurrences.timestamps].slice(-20),
      };
      throw error;
    }
  }

  async confirm(
    notebook: CausalNotebook,
    principal: NotebookPrincipal,
    observation: CausalObservation,
  ) {
    await Promise.all(this.writes);
    const item = [...this.alertBuffer.values()].find(
      (entry) =>
        entry.notebook.path === notebook.path &&
        entry.observation.workspace_id === observation.workspace_id &&
        entry.observation.session_id === observation.session_id &&
        ((observation.triggerKey && entry.observation.triggerKey === observation.triggerKey) ||
          (observation.alert_id && entry.seen.has(observation.alert_id))),
    );
    if (!item?.occurrences.count) return notebook.write(principal, observation);
    clearTimeout(item.timer);
    item.timer = undefined;
    const occurrences = item.occurrences;
    item.occurrences = { count: 0, ids: [], timestamps: [] };
    try {
      return await notebook.write(
        principal,
        { ...observation, triggerKey: observation.triggerKey ?? item.observation.triggerKey },
        { occurrences },
      );
    } catch (error) {
      item.occurrences = {
        count: occurrences.count + item.occurrences.count,
        ids: [...occurrences.ids, ...item.occurrences.ids].slice(-20),
        timestamps: [...occurrences.timestamps, ...item.occurrences.timestamps].slice(-20),
      };
      throw error;
    }
  }

  async flush() {
    await Promise.all(this.writes);
    for (const key of this.alertBuffer.keys()) await this.flushKey(key);
  }

  async close() {
    this.disposed = true;
    for (const item of this.alertBuffer.values()) clearTimeout(item.timer);
    await this.flush();
    this.alertBuffer.clear();
  }
}
