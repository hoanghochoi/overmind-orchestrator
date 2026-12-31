import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { getParentAgentIdFromLabels } from "@getpaseo/protocol/agent-labels";
import { execCommand, type PluginHookAgent, type PluginTurnOutcome } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { OvermindAlert } from "../shared/control.js";
import { ANTI_PATTERNS, type AntiPattern } from "../shared/detection.js";
import { OVERMIND_PROFILES, roleForProvider } from "../shared/providers.js";
import type { OvermindSettings } from "../shared/settings.js";
import type { DetectionLog } from "./detection-log.js";
import type { IntentStore } from "./intent-store.js";
import { CREATION_TICKET_ENV, type CreationTickets, denied, loadSeat, seatFrom } from "./policy.js";
import { readContractLock } from "./contract.js";
import { readTaskAgreement } from "./review.js";
import type { Relay } from "./relay.js";
import type { SeatStore } from "./seat-store.js";

export const WATCHER_WORKSPACE_LABEL = "overmind.watcher.workspace_id";
export const WATCHER_SERVER = "overmind_watcher";

const WATCHER_ANTI_PATTERNS = [
  ...(Object.keys(ANTI_PATTERNS) as AntiPattern[]),
  "law-violation",
  "scope-collision",
  "pre-solving-trap",
  "test-shaped-proof",
] as const;

export const WATCHER_TOOLS = {
  room_snapshot: {
    description:
      "Read-only snapshot of your assigned workspace (room): Lead and Peer seats, agreement, product intent, contract lock, git status/diff summary, and delta timelines since the previous audit.",
    schema: z.object({}).strict(),
  },
  room_read_evidence: {
    description:
      "Read-only deep inspection of either a Lead/Peer timeline inside your room, a workspace file slice (max 200 lines), or the user's Agent Law files (~/.agent-law/LAW.md, ~/.agent-law/ANTIPATTERNS.md).",
    schema: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("timeline"),
          agentId: z.string().trim().min(1),
          limit: z.number().int().min(1).max(30).optional(),
        })
        .strict(),
      z
        .object({
          kind: z.literal("file"),
          path: z.string().trim().min(1).max(500),
          startLine: z.number().int().min(1).optional(),
          endLine: z.number().int().min(1).optional(),
        })
        .strict(),
    ]),
  },
  report_room_finding: {
    description:
      "Report one concrete, evidence-backed Law or anti-pattern finding from your room up to the Supervisor (one-way, turn-boundary mailbox). Never call this without exact evidence; if nothing is actionable, reply NO_FINDINGS instead.",
    schema: z
      .object({
        targetAgentId: z.string().trim().min(1),
        severity: z.enum(["blocker", "warning"]),
        ruleViolated: z.string().trim().min(1).max(120),
        antiPattern: z.enum(WATCHER_ANTI_PATTERNS),
        evidenceRef: z.string().trim().min(1).max(200),
        evidenceExcerpt: z.string().trim().min(1).max(600),
        summary: z.string().trim().min(1).max(400),
        neutralQuestion: z.string().trim().min(1).max(400),
      })
      .strict(),
  },
} as const;

export type WatcherTool = keyof typeof WATCHER_TOOLS;
export const WATCHER_TOOL_NAMES = Object.keys(WATCHER_TOOLS) as WatcherTool[];

interface RoomState {
  workspaceId: string;
  watcherAgentId: string | null;
  turnsSinceAudit: number;
  lastAuditedAt: string | null;
  lastAuditedTurnByAgent: Record<string, string>;
  reauditPending: boolean;
  pendingReason: string | null;
  reportedFindings: Record<string, { at: string; count: number }>;
}

interface WatcherSnapshot {
  rooms: Record<string, RoomState>;
}

const DEDUP_WINDOW_MS = 6 * 60 * 60 * 1000;
const MAX_DELTA_ENTRIES_PER_SEAT = 20;
const MAX_ENTRY_CHARS = 1500;
const MAX_FILE_LINES = 200;

function entryCursor(entry: { turnId?: string | null; item: AgentTimelineItem }, index: number) {
  const item = entry.item as { id?: string; type: string };
  return entry.turnId ? `${entry.turnId}:${item.id ?? index}` : `${item.id ?? index}`;
}

function summarizeTimelineItem(item: AgentTimelineItem): { type: string; text: string } | null {
  if (item.type === "user_message" || item.type === "assistant_message" || item.type === "reasoning") {
    return { type: item.type, text: item.text.slice(0, MAX_ENTRY_CHARS) };
  }
  if (item.type === "tool_call") {
    const raw = JSON.stringify(item);
    return { type: "tool_call", text: raw.slice(0, 600) };
  }
  return null;
}

/** Extract file paths touched by write/edit tool calls in a turn for cross-Peer collision detection. */
export function extractTouchedFiles(items: readonly AgentTimelineItem[]): string[] {
  let start = -1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index]!.type === "user_message") {
      start = index;
      break;
    }
  }
  const files = new Set<string>();
  const writeTools = /\b(?:write_file|edit_file|multi_replace|apply_patch|write|edit|notebook_edit)\b/i;
  for (const item of items.slice(start + 1)) {
    if (item.type !== "tool_call") continue;
    const raw = JSON.stringify(item);
    if (!writeTools.test(raw)) continue;
    for (const match of raw.matchAll(
      /"(?:path|file_path|filePath|target_file|TargetFile|Path)"\s*:\s*"([^"\\]+(?:\\.[^"\\]*)*)"/g,
    )) {
      const normalized = match[1]!.replace(/\\\\/g, "/").replace(/\\/g, "/").trim();
      if (normalized) files.add(normalized);
    }
  }
  return [...files];
}

async function gitSummary(cwd: string): Promise<{ status: string; diffStat: string } | null> {
  try {
    const [status, diff] = await Promise.all([
      execCommand("git", ["status", "--short"], { cwd, timeout: 5000, maxBuffer: 32 * 1024 }),
      execCommand("git", ["diff", "--stat"], { cwd, timeout: 5000, maxBuffer: 32 * 1024 }),
    ]);
    return {
      status: status.stdout.trim().slice(0, 2000),
      diffStat: diff.stdout.trim().slice(0, 2000),
    };
  } catch {
    return null;
  }
}

function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export interface RoomWatcherDependencies {
  seats: SeatStore;
  relay: Relay;
  tickets: CreationTickets;
  intents: IntentStore;
  detections?: DetectionLog;
  onFindingAlert?: (
    source: PluginHookAgent,
    turnId: string | null,
    alert: OvermindAlert,
    paseo: PaseoApi,
  ) => Promise<unknown>;
  statePath?: string;
  homeDirectory?: string;
}

/**
 * Per-workspace (room) read-only governance watcher.
 *
 * Event-driven + stall watchdog: never wakes on idle rooms, audits only delta turns,
 * coalesces concurrent triggers without steering, deduplicates repeated findings,
 * reports one-way to the Supervisor, and auto-archives when all Leads in the room archive.
 */
export class RoomWatcher {
  private readonly rooms = new Map<string, RoomState>();
  private readonly watchdogs = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly activeWatchers = new Set<string>();
  /** Tracks which Peer last edited each path per workspace to catch scope collisions. */
  private readonly recentPeerFiles = new Map<string, Map<string, string>>();
  private saving: Promise<unknown> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: RoomWatcherDependencies) {
    if (deps.statePath) this.restore(deps.statePath);
  }

  private restore(path: string): void {
    try {
      const snapshot = JSON.parse(readFileSync(path, "utf8")) as WatcherSnapshot;
      for (const [workspaceId, room] of Object.entries(snapshot.rooms ?? {})) {
        if (room && typeof room.workspaceId === "string") {
          this.rooms.set(workspaceId, {
            workspaceId,
            watcherAgentId: room.watcherAgentId ?? null,
            turnsSinceAudit: Number(room.turnsSinceAudit ?? 0),
            lastAuditedAt: room.lastAuditedAt ?? null,
            lastAuditedTurnByAgent: room.lastAuditedTurnByAgent ?? {},
            reauditPending: Boolean(room.reauditPending),
            pendingReason: room.pendingReason ?? null,
            reportedFindings: room.reportedFindings ?? {},
          });
        }
      }
    } catch {
      return;
    }
  }

  private persist(): void {
    const path = this.deps.statePath;
    if (!path) return;
    const text = JSON.stringify({ rooms: Object.fromEntries(this.rooms) } satisfies WatcherSnapshot);
    this.saving = this.saving
      .then(async () => {
        await mkdir(dirname(path), { recursive: true });
        const temporary = `${path}.${randomUUID()}.tmp`;
        await writeFile(temporary, text, { mode: 0o600 });
        await rename(temporary, path);
        return undefined;
      })
      .catch(() => undefined);
  }

  async flushState(): Promise<void> {
    await this.saving;
  }

  private room(workspaceId: string): RoomState {
    let state = this.rooms.get(workspaceId);
    if (!state) {
      state = {
        workspaceId,
        watcherAgentId: null,
        turnsSinceAudit: 0,
        lastAuditedAt: null,
        lastAuditedTurnByAgent: {},
        reauditPending: false,
        pendingReason: null,
        reportedFindings: {},
      };
      this.rooms.set(workspaceId, state);
    }
    return state;
  }

  private isEnabled(settings: OvermindSettings): boolean {
    return (
      !this.disposed &&
      settings.detection.mode === "watcher" &&
      Boolean(settings.watcher.provider) &&
      Boolean(settings.watcher.model)
    );
  }

  private clearWatchdog(workspaceId: string): void {
    const existing = this.watchdogs.get(workspaceId);
    if (existing) {
      clearTimeout(existing);
      this.watchdogs.delete(workspaceId);
    }
  }

  private armWatchdog(workspaceId: string, paseo: PaseoApi, settings: OvermindSettings): void {
    if (!this.isEnabled(settings)) return;
    this.clearWatchdog(workspaceId);
    const delayMs = settings.detection.watcher.staleMinutes * 60_000;
    const timer = setTimeout(() => {
      this.watchdogs.delete(workspaceId);
      void this.onWatchdogExpired(workspaceId, paseo, settings).catch(() => undefined);
    }, delayMs);
    timer.unref();
    this.watchdogs.set(workspaceId, timer);
  }

  private async onWatchdogExpired(
    workspaceId: string,
    paseo: PaseoApi,
    settings: OvermindSettings,
  ): Promise<void> {
    if (!this.isEnabled(settings)) return;
    const seats = await this.roomSeats(paseo, workspaceId);
    const stillRunning = seats.some((entry) => entry.status === "running" || entry.activeTurn);
    if (!stillRunning) return;
    await this.triggerAudit(
      workspaceId,
      `stale-watchdog (${settings.detection.watcher.staleMinutes}m)`,
      paseo,
      settings,
    );
  }

  private async roomSeats(paseo: PaseoApi, workspaceId: string) {
    const page = await paseo.agents.list({});
    return page.entries
      .map((entry) => entry.agent)
      .filter((agent) => {
        const role = roleForProvider(agent.provider);
        return (
          !agent.archivedAt &&
          agent.workspaceId === workspaceId &&
          (role === "lead" || role === "peer")
        );
      });
  }

  onTurnStarted(agent: PluginHookAgent, paseo: PaseoApi, settings: OvermindSettings): void {
    const role = roleForProvider(agent.provider);
    if (role === "watcher") {
      this.activeWatchers.add(agent.id);
      return;
    }
    if ((role !== "lead" && role !== "peer") || !agent.workspaceId) return;
    this.armWatchdog(agent.workspaceId, paseo, settings);
  }

  async onTurnEnded(
    agent: PluginHookAgent,
    _turnId: string | null,
    outcome: PluginTurnOutcome,
    paseo: PaseoApi,
    settings: OvermindSettings,
    extra: { blockedHandback?: boolean; touchedFiles?: readonly string[] } = {},
  ): Promise<void> {
    const role = roleForProvider(agent.provider);
    if (role === "watcher") {
      this.activeWatchers.delete(agent.id);
      const workspaceId = agent.workspaceId ?? this.workspaceForWatcher(agent.id);
      if (workspaceId) {
        const state = this.room(workspaceId);
        state.lastAuditedAt = new Date().toISOString();
        if (state.reauditPending && this.isEnabled(settings)) {
          const reason = state.pendingReason ?? "coalesced-delta";
          state.reauditPending = false;
          state.pendingReason = null;
          this.persist();
          await this.triggerAudit(workspaceId, reason, paseo, settings);
        } else {
          this.persist();
        }
      }
      return;
    }
    if ((role !== "lead" && role !== "peer") || !agent.workspaceId) return;
    const workspaceId = agent.workspaceId;
    const seats = await this.roomSeats(paseo, workspaceId);
    const anyRunning = seats.some(
      (entry) => entry.id !== agent.id && (entry.status === "running" || entry.activeTurn),
    );
    if (!anyRunning) this.clearWatchdog(workspaceId);
    if (!this.isEnabled(settings)) return;

    const state = this.room(workspaceId);
    let reason: string | null = null;

    // Detect cross-Peer file collision within the room.
    if (role === "peer" && extra.touchedFiles?.length) {
      let map = this.recentPeerFiles.get(workspaceId);
      if (!map) {
        map = new Map();
        this.recentPeerFiles.set(workspaceId, map);
      }
      const livePeerIds = new Set(
        seats.filter((entry) => roleForProvider(entry.provider) === "peer").map((entry) => entry.id),
      );
      for (const [file, owner] of map) if (!livePeerIds.has(owner)) map.delete(file);
      for (const file of extra.touchedFiles) {
        const previousOwner = map.get(file);
        if (previousOwner && previousOwner !== agent.id) {
          reason = `scope-collision (${file})`;
        }
        map.set(file, agent.id);
      }
    }

    if (!reason && extra.blockedHandback) {
      reason = "blocked-handback";
    }
    if (!reason && role === "lead" && outcome.kind === "completed") {
      const hasRunningPeer = seats.some(
        (entry) =>
          roleForProvider(entry.provider) === "peer" &&
          (entry.status === "running" || entry.activeTurn),
      );
      if (!hasRunningPeer) reason = "lead-ready-for-review";
    }

    state.turnsSinceAudit += 1;
    if (!reason && state.turnsSinceAudit >= settings.detection.watcher.turnBatchSize) {
      reason = `turn-batch (${state.turnsSinceAudit} turns)`;
    }
    this.persist();

    if (reason) await this.triggerAudit(workspaceId, reason, paseo, settings);
  }

  async onDualSeatConverged(
    workspaceId: string | null | undefined,
    paseo: PaseoApi,
    settings: OvermindSettings,
  ): Promise<void> {
    if (!workspaceId || !this.isEnabled(settings)) return;
    await this.triggerAudit(workspaceId, "dual-seat-converged", paseo, settings);
  }

  /** Clear dedup entries after Supervisor acceptance/redirect so fresh regressions surface cleanly. */
  clearRoomFindings(workspaceId: string | null | undefined): void {
    if (!workspaceId) return;
    const state = this.rooms.get(workspaceId);
    if (!state) return;
    state.reportedFindings = {};
    this.recentPeerFiles.delete(workspaceId);
    this.persist();
  }

  async onArchived(agent: PluginHookAgent, paseo: PaseoApi): Promise<void> {
    const role = roleForProvider(agent.provider);
    if (role === "watcher") {
      this.activeWatchers.delete(agent.id);
      const workspaceId = agent.workspaceId ?? this.workspaceForWatcher(agent.id);
      if (workspaceId) {
        this.clearWatchdog(workspaceId);
        const state = this.rooms.get(workspaceId);
        if (state && state.watcherAgentId === agent.id) {
          state.watcherAgentId = null;
          state.reauditPending = false;
          state.pendingReason = null;
          this.persist();
        }
      }
      return;
    }
    if (role !== "lead" || !agent.workspaceId) return;
    const workspaceId = agent.workspaceId;
    const seats = await this.roomSeats(paseo, workspaceId);
    const liveLeads = seats.filter(
      (entry) => entry.id !== agent.id && roleForProvider(entry.provider) === "lead",
    );
    if (liveLeads.length > 0) return;
    // All Leads in this room are archived: auto-archive the room's Watcher and stop timers.
    this.clearWatchdog(workspaceId);
    this.recentPeerFiles.delete(workspaceId);
    const state = this.rooms.get(workspaceId);
    const watcherId = state?.watcherAgentId;
    if (state) {
      state.watcherAgentId = null;
      state.reauditPending = false;
      state.pendingReason = null;
      this.persist();
    }
    if (watcherId) {
      await paseo.agents
        .ref(watcherId)
        .archive()
        .catch(() => undefined);
    }
  }

  private workspaceForWatcher(agentId: string): string | null {
    for (const [workspaceId, state] of this.rooms) {
      if (state.watcherAgentId === agentId) return workspaceId;
    }
    return null;
  }

  /** Trigger (or coalesce) a room audit for `workspaceId`. Spawns the Watcher lazily on first audit. */
  async triggerAudit(
    workspaceId: string,
    reason: string,
    paseo: PaseoApi,
    settings: OvermindSettings,
  ): Promise<{ triggered: boolean; watcherAgentId: string | null; reason: string }> {
    if (!this.isEnabled(settings)) {
      return {
        triggered: false,
        watcherAgentId: null,
        reason: "Watcher mode is off or Overmind Watcher provider/model is unconfigured.",
      };
    }
    const state = this.room(workspaceId);
    const prompt = [
      `[Overmind Room Audit · trigger: ${reason}]`,
      `Workspace ID: ${workspaceId}`,
      "Call room_snapshot first to inspect the delta since the last audit. Verify any suspicion with room_read_evidence. Call report_room_finding ONLY for concrete, evidence-backed Law or anti-pattern violations. If nothing is actionable, reply NO_FINDINGS and end your turn.",
    ].join("\n\n");

    // Verify existing Watcher is still live.
    if (state.watcherAgentId) {
      const existing = (await paseo.agents.ref(state.watcherAgentId).refresh())?.agent;
      if (!existing || existing.archivedAt) {
        state.watcherAgentId = null;
        this.activeWatchers.delete(state.watcherAgentId ?? "");
      } else if (
        this.activeWatchers.has(existing.id) ||
        existing.status === "running" ||
        existing.activeTurn
      ) {
        state.reauditPending = true;
        state.pendingReason = reason;
        this.persist();
        return {
          triggered: false,
          watcherAgentId: existing.id,
          reason: `Watcher busy; coalesced re-audit (${reason})`,
        };
      } else {
        state.turnsSinceAudit = 0;
        this.activeWatchers.add(existing.id);
        this.persist();
        await paseo.agents.ref(existing.id).send(prompt, { activeTurnBehavior: "steer" });
        return { triggered: true, watcherAgentId: existing.id, reason };
      }
    }

    // Lazy spawn the room Watcher.
    const workspaces = await paseo.workspaces.list().catch(() => ({ entries: [] }));
    const ws = workspaces.entries.find((entry) => entry.id === workspaceId);
    const wsName = ws?.name || ws?.projectDisplayName || workspaceId.slice(0, 8);
    const handle = await paseo.workspaces.ref(workspaceId).agents.create({
      config: {
        provider: `${OVERMIND_PROFILES.watcher.id}/${settings.watcher.model}`,
        ...(settings.watcher.thinkingOptionId
          ? { thinkingOptionId: settings.watcher.thinkingOptionId }
          : {}),
        ...(settings.watcher.modeId ? { modeId: settings.watcher.modeId } : {}),
      },
      title: `Watcher - ${wsName}`,
      prompt,
      labels: {
        "overmind.role": "watcher",
        [WATCHER_WORKSPACE_LABEL]: workspaceId,
      },
      env: {
        [CREATION_TICKET_ENV]: this.deps.tickets.issue("watcher", `room:${workspaceId}`),
      },
    });
    state.watcherAgentId = handle.id;
    state.turnsSinceAudit = 0;
    this.activeWatchers.add(handle.id);
    this.persist();
    return { triggered: true, watcherAgentId: handle.id, reason };
  }

  /** Execute one scoped MCP tool call on behalf of an authenticated `overmind-watcher` seat. */
  async callTool(
    callerId: string,
    name: string,
    raw: unknown,
    paseo: PaseoApi,
  ): Promise<unknown> {
    const caller = await loadSeat(paseo, this.deps.seats, callerId);
    if (!caller || caller.archivedAt || caller.role !== "watcher")
      denied("overmind_watcher tools require an active Overmind Watcher seat");
    const tool = WATCHER_TOOLS[name as WatcherTool];
    if (!tool) denied(`Unknown watcher tool: ${name}`);
    const workspaceId = caller.labels[WATCHER_WORKSPACE_LABEL] ?? caller.workspaceId;
    if (!workspaceId) denied("Watcher is not bound to a workspace");
    const input = tool.schema.parse(raw ?? {});

    switch (name as WatcherTool) {
      case "room_snapshot":
        return this.roomSnapshot(workspaceId, caller.cwd, paseo);
      case "room_read_evidence":
        return this.roomReadEvidence(
          workspaceId,
          caller.cwd,
          input as z.infer<typeof WATCHER_TOOLS.room_read_evidence.schema>,
          paseo,
        );
      case "report_room_finding":
        return this.reportRoomFinding(
          caller.id,
          workspaceId,
          input as z.infer<typeof WATCHER_TOOLS.report_room_finding.schema>,
          paseo,
        );
    }
  }

  private async roomSnapshot(workspaceId: string, cwd: string, paseo: PaseoApi) {
    const state = this.room(workspaceId);
    const seats = await this.roomSeats(paseo, workspaceId);
    const overlays = await this.deps.seats.getMany(seats.map((entry) => entry.id));

    const workspaces = await paseo.workspaces.list().catch(() => ({ entries: [] }));
    const ws = workspaces.entries.find((entry) => entry.id === workspaceId);
    const projectName = ws?.projectDisplayName ?? "";
    const productIntent = projectName ? await this.deps.intents.read(projectName) : null;

    const lead = seats.find((entry) => roleForProvider(entry.provider) === "lead");
    const leadSeat = lead ? seatFrom(lead, overlays[lead.id] ?? {}) : null;
    const agreement = leadSeat ? readTaskAgreement(leadSeat) : null;
    const contractLock = leadSeat ? readContractLock(leadSeat) : null;

    const deltaTimelines: Record<
      string,
      {
        title: string | null;
        role: string | null;
        status: string;
        entries: Array<{ cursor: string; type: string; text: string }>;
      }
    > = {};

    for (const seat of seats) {
      const page = await paseo.agents
        .ref(seat.id)
        .timeline.refetch({ direction: "tail", limit: 30 });
      const lastCursor = state.lastAuditedTurnByAgent[seat.id];
      let slice = page.entries;
      if (lastCursor) {
        const foundIndex = page.entries.findLastIndex(
          (entry, index) => entryCursor(entry, index) === lastCursor,
        );
        if (foundIndex >= 0) slice = page.entries.slice(foundIndex + 1);
      }
      const summarized = slice
        .slice(-MAX_DELTA_ENTRIES_PER_SEAT)
        .map((entry, idx) => {
          const item = summarizeTimelineItem(entry.item);
          return item
            ? { cursor: entryCursor(entry, idx), type: item.type, text: item.text }
            : null;
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      if (page.entries.length > 0) {
        const lastIndex = page.entries.length - 1;
        state.lastAuditedTurnByAgent[seat.id] = entryCursor(page.entries[lastIndex]!, lastIndex);
      }
      deltaTimelines[seat.id] = {
        title: seat.title,
        role: roleForProvider(seat.provider),
        status: seat.status,
        entries: summarized,
      };
    }
    this.persist();

    return {
      workspaceId,
      project: projectName || null,
      cwd,
      lastAuditedAt: state.lastAuditedAt,
      agreement,
      contractLock,
      productIntent,
      git: await gitSummary(cwd),
      seats: seats.map((seat) => ({
        agentId: seat.id,
        title: seat.title,
        role: roleForProvider(seat.provider),
        status: seat.status,
        parentAgentId: getParentAgentIdFromLabels(seat.labels) ?? null,
        labels: Object.fromEntries(
          Object.entries({ ...seat.labels, ...(overlays[seat.id] ?? {}) }).filter(([key]) =>
            key.startsWith("overmind."),
          ),
        ),
      })),
      deltaTimelines,
    };
  }

  private async roomReadEvidence(
    workspaceId: string,
    cwd: string,
    input: z.infer<typeof WATCHER_TOOLS.room_read_evidence.schema>,
    paseo: PaseoApi,
  ) {
    if (input.kind === "timeline") {
      const target = await loadSeat(paseo, this.deps.seats, input.agentId);
      if (
        !target ||
        target.archivedAt ||
        target.workspaceId !== workspaceId ||
        (target.role !== "lead" && target.role !== "peer")
      )
        denied("room_read_evidence can only inspect Lead or Peer seats in your workspace");
      const page = await paseo.agents
        .ref(target.id)
        .timeline.refetch({ direction: "tail", limit: input.limit ?? 20 });
      return {
        agentId: target.id,
        title: target.title,
        role: target.role,
        items: page.entries
          .map((entry) => summarizeTimelineItem(entry.item))
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
      };
    }

    // File read: strictly restricted to workspace files or ~/.agent-law/{LAW,ANTIPATTERNS}.md
    const home = resolve(this.deps.homeDirectory ?? homedir());
    const allowedLawFiles = new Set([
      resolve(home, ".agent-law", "LAW.md"),
      resolve(home, ".agent-law", "ANTIPATTERNS.md"),
    ]);
    const workspaceRoot = await realpath(cwd).catch(() => resolve(cwd));
    const expanded = input.path.startsWith("~/") || input.path.startsWith("~\\")
      ? join(home, input.path.slice(2))
      : input.path;
    const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(workspaceRoot, expanded);
    const resolvedTarget = await realpath(candidate).catch(() => candidate);
    const isLawFile = allowedLawFiles.has(candidate) || allowedLawFiles.has(resolvedTarget);
    if (!isLawFile && !isWithin(workspaceRoot, resolvedTarget))
      denied("room_read_evidence only reads files inside your workspace or ~/.agent-law/");
    const content = await readFile(resolvedTarget, "utf8");
    const lines = content.split(/\r?\n/);
    const start = Math.max(1, input.startLine ?? 1);
    const end = Math.min(lines.length, input.endLine ?? start + MAX_FILE_LINES - 1, start + MAX_FILE_LINES - 1);
    return {
      path: resolvedTarget,
      totalLines: lines.length,
      startLine: start,
      endLine: end,
      content: lines.slice(start - 1, end).join("\n").slice(0, 12_000),
    };
  }

  private async findRoomSupervisor(
    workspaceId: string,
    targetAgentId: string,
    paseo: PaseoApi,
  ) {
    const seats = await this.roomSeats(paseo, workspaceId);
    const ordered = [
      ...seats.filter((entry) => entry.id === targetAgentId),
      ...seats.filter((entry) => roleForProvider(entry.provider) === "lead"),
    ];
    for (const start of ordered) {
      const visited = new Set<string>();
      let parentId: string | null | undefined = getParentAgentIdFromLabels(start.labels);
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId);
        const current = (await paseo.agents.ref(parentId).refresh())?.agent;
        if (!current || current.archivedAt) break;
        if (roleForProvider(current.provider) === "supervisor") return current;
        parentId = getParentAgentIdFromLabels(current.labels);
      }
    }
    return null;
  }

  private async reportRoomFinding(
    watcherId: string,
    workspaceId: string,
    input: z.infer<typeof WATCHER_TOOLS.report_room_finding.schema>,
    paseo: PaseoApi,
  ) {
    const target = await loadSeat(paseo, this.deps.seats, input.targetAgentId);
    if (
      !target ||
      target.archivedAt ||
      target.workspaceId !== workspaceId ||
      (target.role !== "lead" && target.role !== "peer")
    )
      denied("report_room_finding target must be an active Lead or Peer in your workspace");

    const state = this.room(workspaceId);
    const now = Date.now();
    // Prune expired dedup keys
    for (const [key, entry] of Object.entries(state.reportedFindings)) {
      if (now - Date.parse(entry.at) > DEDUP_WINDOW_MS) delete state.reportedFindings[key];
    }
    const dedupKey = createHash("sha256")
      .update(
        JSON.stringify([
          workspaceId,
          target.id,
          input.ruleViolated.trim().toLowerCase(),
          input.antiPattern,
          input.summary.trim().replace(/\s+/g, " ").toLowerCase(),
        ]),
      )
      .digest("hex")
      .slice(0, 24);
    const existing = state.reportedFindings[dedupKey];
    if (existing) {
      existing.count += 1;
      existing.at = new Date(now).toISOString();
      this.persist();
      return { delivered: false, deduplicated: true, dedupKey };
    }

    const supervisor = await this.findRoomSupervisor(workspaceId, target.id, paseo);
    if (!supervisor) {
      return {
        delivered: false,
        deduplicated: false,
        error: "No live Overmind Supervisor found above this room.",
      };
    }

    const alertId = `watcher:${workspaceId}:${dedupKey}:${now}`;
    const timestamp = new Date(now).toISOString();
    const alert: OvermindAlert = {
      id: alertId,
      agentId: target.id,
      title: target.title ?? target.id,
      timestamp,
      tier: "watcher",
      score: input.severity === "blocker" ? 1 : 0.85,
      patterns: [input.ruleViolated],
      antiPatterns: [input.antiPattern],
      excerpt: `${input.summary} [${input.evidenceRef}] — ${input.evidenceExcerpt}`.slice(0, 500),
      jev: null,
      supervisorDelivery: { status: "sent", agentId: supervisor.id, error: null },
      supervisorNotified: true,
      error: null,
    };

    const hookAgent: PluginHookAgent = {
      id: target.id,
      workspaceId,
      parentAgentId: target.parentId,
      provider: target.provider,
      cwd: target.cwd,
      title: target.title,
      background: false,
      metadata: {},
    };
    await this.deps.onFindingAlert?.(hookAgent, input.evidenceRef, alert, paseo).catch(() => undefined);

    const tag = input.severity === "blocker" ? "[OVERMIND WATCHER · BLOCKER]" : "[OVERMIND WATCHER · WARNING]";
    const notice = [
      tag,
      `Room (workspace): ${workspaceId}`,
      `Agent nguồn: ${target.title ?? target.id} (${target.id})`,
      `Luật / Anti-pattern: ${input.ruleViolated} (${input.antiPattern})`,
      `Tóm tắt: ${input.summary}`,
      `Bằng chứng (${input.evidenceRef}):\n${input.evidenceExcerpt}`,
      `Câu hỏi trung lập cho Supervisor: ${input.neutralQuestion}`,
      ...(alert.notebookContext
        ? [`Notebook review context: ${JSON.stringify({ ...alert.notebookContext, alert_id: alert.id })}`]
        : []),
      "Đây là cảnh báo 1 chiều từ Room Watcher (không gửi xuống Lead/Peer). Hãy xác minh và quyết định có cần can thiệp hay không.",
    ].join("\n");

    // Deliver strictly one-way to Supervisor via turn-boundary mailbox (never steers busy Supervisor).
    await this.deps.relay.deliver(paseo, supervisor.id, {
      text: notice,
      sourceAgentId: watcherId,
    });

    state.reportedFindings[dedupKey] = { at: timestamp, count: 1 };
    this.persist();

    await this.deps.detections
      ?.record({
        at: timestamp,
        agentId: target.id,
        title: target.title ?? target.id,
        role: target.role,
        turnId: input.evidenceRef,
        stage: "watcher",
        patterns: [input.ruleViolated],
        antiPatterns: [input.antiPattern],
        matched: alert.excerpt,
        semanticScore: null,
        threshold: 0,
        confirmed: true,
        jev: null,
        error: null,
      })
      .catch(() => undefined);

    return {
      delivered: true,
      deduplicated: false,
      supervisorId: supervisor.id,
      alertId,
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.watchdogs.values()) clearTimeout(timer);
    this.watchdogs.clear();
    this.activeWatchers.clear();
  }
}
