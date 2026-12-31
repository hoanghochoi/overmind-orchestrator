import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import { overmindSettings } from "../shared/settings.js";
import { CreationTickets } from "../server/policy.js";
import { SeatStore } from "../server/seat-store.js";
import { Relay } from "../server/relay.js";
import { IntentStore } from "../server/intent-store.js";
import { DetectionLog } from "../server/detection-log.js";
import { DetectionMonitor, detectBlockedHandback, detectOutput } from "../server/detection.js";
import { DriverRegistry } from "../server/adapters/index.js";
import {
  RoomWatcher,
  WATCHER_WORKSPACE_LABEL,
  extractTouchedFiles,
} from "../server/watcher.js";

interface FakeAgent {
  id: string;
  provider: string;
  title: string | null;
  workspaceId: string;
  cwd: string;
  status: string;
  activeTurn: unknown;
  archivedAt: string | null;
  labels: Record<string, string>;
  timeline: Array<{ turnId: string; item: AgentTimelineItem }>;
}

function fakeHost(workspaceDir: string) {
  const agents = new Map<string, FakeAgent>();
  const sent: Array<{ agentId: string; text: string; sourceAgentId?: string }> = [];
  const archived: string[] = [];
  let createdCount = 0;

  const api = {
    workspaces: {
      list: async () => ({
        entries: [
          {
            id: "ws-room-1",
            name: "Room One",
            projectDisplayName: "Project Alpha",
            workspaceDirectory: workspaceDir,
          },
          {
            id: "ws-room-2",
            name: "Room Two",
            projectDisplayName: "Project Beta",
            workspaceDirectory: workspaceDir,
          },
        ],
      }),
      ref: (workspaceId: string) => ({
        agents: {
          create: async (input: {
            config: { provider: string };
            title?: string;
            prompt?: string;
            labels?: Record<string, string>;
          }) => {
            const id = `watcher-${++createdCount}`;
            agents.set(id, {
              id,
              provider: input.config.provider.split("/", 1)[0]!,
              title: input.title ?? id,
              workspaceId,
              cwd: workspaceDir,
              status: "running",
              activeTurn: { turnId: "t-init" },
              archivedAt: null,
              labels: { ...(input.labels ?? {}) },
              timeline: input.prompt
                ? [{ turnId: "t-init", item: { type: "user_message", text: input.prompt } as AgentTimelineItem }]
                : [],
            });
            return { id };
          },
        },
      }),
    },
    agents: {
      list: async () => ({
        entries: [...agents.values()].map((agent) => ({ agent })),
      }),
      ref: (id: string) => ({
        refresh: async () => {
          const found = agents.get(id);
          return found ? { agent: found } : null;
        },
        send: async (text: string, opts?: { sourceAgentId?: string }) => {
          sent.push({ agentId: id, text, sourceAgentId: opts?.sourceAgentId });
        },
        archive: async () => {
          const found = agents.get(id);
          if (found) found.archivedAt = new Date().toISOString();
          archived.push(id);
        },
        timeline: {
          refetch: async () => ({
            entries: agents.get(id)?.timeline ?? [],
          }),
          append: async () => undefined,
        },
      }),
    },
  } as unknown as PaseoApi;

  return { api, agents, sent, archived };
}

function hookAgent(agent: FakeAgent): PluginHookAgent {
  return {
    id: agent.id,
    workspaceId: agent.workspaceId,
    parentAgentId: agent.labels["paseo.parent-agent-id"] ?? null,
    provider: agent.provider,
    cwd: agent.cwd,
    title: agent.title,
    background: false,
    metadata: {},
  };
}

describe("Room Watcher seat", () => {
  test("spawns lazily on turn batch, coalesces while busy, and auto-archives when last Lead archives", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "overmind-watcher-"));
    try {
      const host = fakeHost(dir);
      const seats = new SeatStore(path.join(dir, "seats.json"));
      const relay = new Relay(seats, path.join(dir, "relay.json"));
      const tickets = new CreationTickets();
      const intents = new IntentStore(path.join(dir, "intent.json"));
      const watcher = new RoomWatcher({
        seats,
        relay,
        tickets,
        intents,
        statePath: path.join(dir, "watcher-state.json"),
        homeDirectory: dir,
      });

      const sup: FakeAgent = {
        id: "sup-1",
        provider: "overmind-supervisor",
        title: "Sup",
        workspaceId: "ws-room-1",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: {},
        timeline: [],
      };
      const lead: FakeAgent = {
        id: "lead-1",
        provider: "overmind-lead",
        title: "Lead",
        workspaceId: "ws-room-1",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: { "paseo.parent-agent-id": "sup-1" },
        timeline: [],
      };
      const peer: FakeAgent = {
        id: "peer-1",
        provider: "overmind-peer",
        title: "Peer",
        workspaceId: "ws-room-1",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: { "paseo.parent-agent-id": "lead-1" },
        timeline: [],
      };
      host.agents.set(sup.id, sup);
      host.agents.set(lead.id, lead);
      host.agents.set(peer.id, peer);

      const settings = overmindSettings.schema.parse({
        watcher: { provider: "antigravity", model: "gemini-4-carbon" },
        detection: { mode: "watcher", watcher: { turnBatchSize: 3, staleMinutes: 15 } },
      });

      // Turn 1 & 2 of Peer do not spawn Watcher yet.
      await watcher.onTurnEnded(hookAgent(peer), "t1", { kind: "completed" }, host.api, settings);
      await watcher.onTurnEnded(hookAgent(peer), "t2", { kind: "completed" }, host.api, settings);
      expect(host.agents.has("watcher-1")).toBe(false);

      // Turn 3 hits batch size -> lazy spawn Watcher.
      await watcher.onTurnEnded(hookAgent(peer), "t3", { kind: "completed" }, host.api, settings);
      const spawned = host.agents.get("watcher-1");
      expect(spawned).toBeDefined();
      expect(spawned?.labels[WATCHER_WORKSPACE_LABEL]).toBe("ws-room-1");

      // While Watcher is running, another milestone coalesces instead of steering it.
      await watcher.onTurnEnded(hookAgent(peer), "t4", { kind: "completed" }, host.api, settings, {
        blockedHandback: true,
      });
      expect(host.sent.filter((entry) => entry.agentId === "watcher-1")).toHaveLength(0);

      // When Watcher finishes its turn, the coalesced re-audit fires immediately.
      spawned!.status = "idle";
      spawned!.activeTurn = null;
      await watcher.onTurnEnded(hookAgent(spawned!), "wt1", { kind: "completed" }, host.api, settings);
      expect(host.sent.filter((entry) => entry.agentId === "watcher-1")).toHaveLength(1);
      expect(host.sent[0]!.text).toContain("blocked-handback");

      // Archiving the last Lead in the workspace auto-archives the Watcher.
      lead.archivedAt = new Date().toISOString();
      await watcher.onArchived(hookAgent(lead), host.api);
      expect(host.archived).toContain("watcher-1");
      watcher.dispose();
      await watcher.flushState();
      await relay.flushState();
      await seats.flush();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("triggers immediately on cross-Peer file collision and enforces scoped read-only MCP + 1-way Supervisor delivery", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "overmind-watcher-mcp-"));
    try {
      await writeFile(path.join(dir, "app.ts"), "line1\nline2\nline3\n", "utf8");
      await mkdir(path.join(dir, ".agent-law"), { recursive: true });
      await writeFile(path.join(dir, ".agent-law", "LAW.md"), "# Law\nLaw 1\n", "utf8");

      const host = fakeHost(dir);
      const seats = new SeatStore(path.join(dir, "seats.json"));
      const relay = new Relay(seats, path.join(dir, "relay.json"));
      const tickets = new CreationTickets();
      const intents = new IntentStore(path.join(dir, "intent.json"));
      const detections = new DetectionLog(path.join(dir, "detections.jsonl"));
      const alerts: unknown[] = [];
      const watcher = new RoomWatcher({
        seats,
        relay,
        tickets,
        intents,
        detections,
        statePath: path.join(dir, "watcher-state.json"),
        homeDirectory: dir,
        onFindingAlert: async (_source, _turnId, alert) => {
          alerts.push(alert);
        },
      });

      const sup: FakeAgent = {
        id: "sup-1",
        provider: "overmind-supervisor",
        title: "Sup",
        workspaceId: "ws-room-1",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: {},
        timeline: [],
      };
      const lead: FakeAgent = {
        id: "lead-1",
        provider: "overmind-lead",
        title: "Lead",
        workspaceId: "ws-room-1",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: { "paseo.parent-agent-id": "sup-1" },
        timeline: [
          {
            turnId: "l1",
            item: { type: "assistant_message", text: "Delegated task to peers" } as AgentTimelineItem,
          },
        ],
      };
      const peerA: FakeAgent = {
        id: "peer-a",
        provider: "overmind-peer",
        title: "Peer A",
        workspaceId: "ws-room-1",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: { "paseo.parent-agent-id": "lead-1" },
        timeline: [
          { turnId: "p1", item: { type: "assistant_message", text: "Edited app.ts" } as AgentTimelineItem },
        ],
      };
      const peerB: FakeAgent = {
        id: "peer-b",
        provider: "overmind-peer",
        title: "Peer B",
        workspaceId: "ws-room-1",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: { "paseo.parent-agent-id": "lead-1" },
        timeline: [],
      };
      const otherPeer: FakeAgent = {
        id: "peer-other",
        provider: "overmind-peer",
        title: "Other Room Peer",
        workspaceId: "ws-room-2",
        cwd: dir,
        status: "idle",
        activeTurn: null,
        archivedAt: null,
        labels: {},
        timeline: [],
      };
      for (const a of [sup, lead, peerA, peerB, otherPeer]) host.agents.set(a.id, a);

      const settings = overmindSettings.schema.parse({
        watcher: { provider: "codex", model: "chosen" },
        detection: { mode: "watcher", watcher: { turnBatchSize: 5, staleMinutes: 15 } },
      });

      // Extract touched files helper
      expect(
        extractTouchedFiles([
          { type: "user_message", text: "edit" } as AgentTimelineItem,
          {
            type: "tool_call",
            name: "edit_file",
            input: { Path: "C:\\repo\\app.ts" },
          } as unknown as AgentTimelineItem,
        ]),
      ).toEqual(["C:/repo/app.ts"]);

      // Peer A edits app.ts -> no collision yet
      await watcher.onTurnEnded(hookAgent(peerA), "t1", { kind: "completed" }, host.api, settings, {
        touchedFiles: ["app.ts"],
      });
      expect(host.agents.has("watcher-1")).toBe(false);

      // Peer B edits same app.ts -> immediate scope-collision trigger!
      await watcher.onTurnEnded(hookAgent(peerB), "t2", { kind: "completed" }, host.api, settings, {
        touchedFiles: ["app.ts"],
      });
      expect(host.agents.has("watcher-1")).toBe(true);

      // First room_snapshot returns delta entries and advances cursor
      const snap1 = (await watcher.callTool("watcher-1", "room_snapshot", {}, host.api)) as {
        deltaTimelines: Record<string, { entries: unknown[] }>;
      };
      expect(snap1.deltaTimelines["peer-a"]!.entries).toHaveLength(1);
      expect(snap1.deltaTimelines["peer-other"]).toBeUndefined();

      // Second room_snapshot with no new turns returns empty delta (no context bloat)
      const snap2 = (await watcher.callTool("watcher-1", "room_snapshot", {}, host.api)) as {
        deltaTimelines: Record<string, { entries: unknown[] }>;
      };
      expect(snap2.deltaTimelines["peer-a"]!.entries).toHaveLength(0);

      // room_read_evidence allows workspace file and ~/.agent-law/LAW.md, blocks outside paths & other room
      const fileSlice = (await watcher.callTool(
        "watcher-1",
        "room_read_evidence",
        { kind: "file", path: "app.ts", startLine: 1, endLine: 2 },
        host.api,
      )) as { content: string };
      expect(fileSlice.content).toBe("line1\nline2");

      const lawSlice = (await watcher.callTool(
        "watcher-1",
        "room_read_evidence",
        { kind: "file", path: "~/.agent-law/LAW.md" },
        host.api,
      )) as { content: string };
      expect(lawSlice.content).toContain("Law 1");

      await expect(
        watcher.callTool(
          "watcher-1",
          "room_read_evidence",
          { kind: "file", path: "../outside-secret.txt" },
          host.api,
        ),
      ).rejects.toThrow("OVERMIND_ROLE_DENIED");

      await expect(
        watcher.callTool(
          "watcher-1",
          "room_read_evidence",
          { kind: "timeline", agentId: "peer-other" },
          host.api,
        ),
      ).rejects.toThrow("OVERMIND_ROLE_DENIED");

      // Non-watcher cannot call watcher tools
      await expect(watcher.callTool("lead-1", "room_snapshot", {}, host.api)).rejects.toThrow(
        "OVERMIND_ROLE_DENIED",
      );

      // report_room_finding delivers 1-way to Supervisor only, deduplicates repeats
      const finding = {
        targetAgentId: "peer-b",
        severity: "blocker" as const,
        ruleViolated: "Law 7",
        antiPattern: "scope-collision" as const,
        evidenceRef: "peer-b:t2",
        evidenceExcerpt: "Both Peer A and Peer B modified app.ts concurrently.",
        summary: "Two Peers edited app.ts in the same workspace.",
        neutralQuestion: "Should Lead serialize ownership of app.ts before integrating?",
      };
      const first = (await watcher.callTool(
        "watcher-1",
        "report_room_finding",
        finding,
        host.api,
      )) as { delivered: boolean; deduplicated: boolean; supervisorId: string };
      expect(first).toMatchObject({ delivered: true, deduplicated: false, supervisorId: "sup-1" });
      // Delivered ONLY to Supervisor, never to Lead or Peer!
      expect(host.sent.map((entry) => entry.agentId)).toEqual(["sup-1"]);
      expect(host.sent[0]!.text).toContain("[OVERMIND WATCHER · BLOCKER]");
      expect(alerts).toHaveLength(1);

      // Duplicate finding is deduplicated without spamming Supervisor
      const second = (await watcher.callTool(
        "watcher-1",
        "report_room_finding",
        finding,
        host.api,
      )) as { delivered: boolean; deduplicated: boolean };
      expect(second).toMatchObject({ delivered: false, deduplicated: true });
      expect(host.sent).toHaveLength(1);

      // Cross-room finding is rejected
      await expect(
        watcher.callTool(
          "watcher-1",
          "report_room_finding",
          { ...finding, targetAgentId: "peer-other" },
          host.api,
        ),
      ).rejects.toThrow("OVERMIND_ROLE_DENIED");

      watcher.dispose();
      await watcher.flushState();
      await relay.flushState();
      await seats.flush();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("disables regex/MiniLM in watcher mode, fixes blocked-handback anti-pattern, and isolates watcher role env", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "overmind-watcher-mode-"));
    try {
      const settings = overmindSettings.schema.parse({
        detection: { mode: "watcher" },
      });
      // Regex + semantic output detection is skipped in watcher mode.
      expect(await detectOutput(settings, "I am blocked and still failing")).toBeNull();

      // blocked-handback is classified as loss-of-momentum rather than repeated-local-patch.
      expect(
        detectBlockedHandback([
          { type: "user_message", text: "run tests" } as AgentTimelineItem,
          { type: "assistant_message", text: "BLOCKED: Missing rustup" } as AgentTimelineItem,
        ]),
      ).toMatchObject({
        tier: "structural",
        patterns: ["blocked-handback"],
        antiPatterns: ["loss-of-momentum"],
      });

      // Watcher turns are never monitored by DetectionMonitor.
      const refetch = vi.fn();
      const api = {
        agents: {
          ref: () => ({
            refresh: async () => ({ agent: { labels: {} } }),
            timeline: { refetch, append: vi.fn() },
          }),
        },
      } as unknown as PaseoApi;
      const monitor = new DetectionMonitor();
      await monitor.onTurnEnded(
        {
          id: "watcher-1",
          provider: "overmind-watcher",
          cwd: dir,
          workspaceId: "ws-1",
          parentAgentId: null,
          title: "Watcher",
          background: false,
          metadata: {},
        },
        "wt-1",
        { kind: "completed" },
        api,
        settings,
      );
      expect(refetch).not.toHaveBeenCalled();
      monitor.dispose();

      // Watcher role environment is strictly read-only across Codex and Antigravity.
      const codexEnv = await DriverRegistry.getAdapter("codex").buildSpawnEnv("watcher", {
        homeDirectory: dir,
      });
      expect(codexEnv.OVERMIND_SANDBOX_MODE).toBe("read-only");
      expect(codexEnv.OVERMIND_AGENTS_ENABLED).toBe("false");
      expect(codexEnv.OVERMIND_WEBSEARCH_ENABLED).toBe("false");

      const agyEnv = await DriverRegistry.getAdapter("antigravity").buildSpawnEnv("watcher", {
        homeDirectory: dir,
      });
      expect(agyEnv.OVERMIND_AGY_AGENT).toBe("overmind-watcher");
      expect(agyEnv).not.toHaveProperty("USERPROFILE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
