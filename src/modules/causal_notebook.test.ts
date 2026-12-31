import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PaseoApi } from "@getpaseo/client";
import type { OvermindAlert } from "../../shared/control.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  CausalNotebook,
  CausalObservationSchema,
  NOTEBOOK_TOOLS,
  type CausalObservation,
} from "./causal_notebook.js";
import { createNotebookActions } from "../actions/notebook.js";
import { CapabilityService } from "../../server/capabilities.js";
import { Coordinator } from "../../server/coordination.js";
import { CreationTickets } from "../../server/policy.js";
import { Relay } from "../../server/relay.js";
import { SeatStore } from "../../server/seat-store.js";
import { DetectionLog } from "../../server/detection-log.js";
import { RepetitionTracker } from "../../server/repetition.js";
import { IntentStore } from "../../server/intent-store.js";
import { NotebookAlertBuffer } from "../../server/notebook-capture.js";
import { DetectionMonitor } from "../../server/detection.js";
import { OVERMIND_EVENT_ALERT } from "../../server/hybrid_sensor.js";
import { overmindSettings } from "../../shared/settings.js";
import { SkillFilteringEngine } from "./skills_engine.js";

vi.mock("../../server/embedding.js", () => ({
  configureEmbeddingRuntime: vi.fn(),
  encodeTexts: vi.fn(async () => [
    [1, 0],
    [1, 0],
  ]),
}));

const supervisor = { provider: "overmind-supervisor", agentId: "supervisor" };
const observation: CausalObservation = {
  workspace_id: "project",
  session_id: "session-1",
  observation: "Repeated waiting",
  evidence: [
    {
      kind: "tool_output",
      content: "quota exhausted\nRetry later",
      metadata: { score: 0.9, nested: [true, null] },
    },
  ],
  suspected_mechanism: "quota exhaustion",
  impact: "Review stalled",
  recommendation: "Choose an available model before retrying",
  protocol_candidate: true,
  anti_pattern: "waiting",
};
const directories: string[] = [];
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "overmind-notebook-"));
  directories.push(path);
  return path;
}
const notebookAt = (cwd: string) => new CausalNotebook(cwd, join(cwd, "state"));
function sensorFixture(cwd: string) {
  const source = {
    id: "lead",
    provider: "overmind-lead",
    workspaceId: "project",
    parentAgentId: "supervisor",
    cwd,
    title: "Lead",
  };
  const api = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({
          agent: {
            id,
            provider: id === "supervisor" ? "overmind-supervisor" : "overmind-lead",
            archivedAt: null,
            persistence: { sessionId: "sensor-session" },
            labels: { "paseo.parent-agent-id": id === "lead" ? "supervisor" : "" },
          },
        }),
      }),
    },
    workspaces: { ref: () => ({ refresh: async () => ({ projectRootPath: cwd }) }) },
  } as unknown as PaseoApi;
  const alert = (id: string, changes: Partial<OvermindAlert> = {}): OvermindAlert => ({
    id,
    agentId: "lead",
    title: "Lead",
    timestamp: new Date().toISOString(),
    tier: "semantic",
    score: 0.9,
    patterns: [],
    antiPatterns: ["loss-of-momentum"],
    excerpt: "The same migration is still blocked",
    jev: null,
    error: null,
    supervisorNotified: false,
    supervisorDelivery: { status: "queued", agentId: null, error: null },
    ...changes,
  });
  return { source, api, alert };
}
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("Causal Notebook durable storage", () => {
  test("CRUD preserves structured evidence, IDs and timestamps across new instances", async () => {
    const cwd = await directory();
    const notebook = notebookAt(cwd);
    const entry = await notebook.write(supervisor, observation);
    expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(entry.timestamp).toISOString()).toBe(entry.timestamp);
    const reloaded = notebookAt(cwd);
    expect(await reloaded.read(supervisor)).toEqual([entry]);
    expect(entry.evidence).toEqual(observation.evidence);
    const updated = await reloaded.update(supervisor, entry.id, {
      ...observation,
      impact: "Recovered",
    });
    expect(updated).toMatchObject({
      id: entry.id,
      timestamp: entry.timestamp,
      impact: "Recovered",
    });
    expect(
      await reloaded.read(supervisor, {
        keyword: "recovered",
        workspace_id: "project",
        anti_pattern: "waiting",
      }),
    ).toHaveLength(1);
    expect(await reloaded.read(supervisor, { workspace_id: "other-project" })).toEqual([]);
    expect(await reloaded.read(supervisor, { anti_pattern: "other-pattern" })).toEqual([]);
    expect(await reloaded.delete(supervisor, entry.id)).toBe(true);
    expect(await reloaded.delete(supervisor, entry.id)).toBe(false);
    expect(await notebookAt(cwd).read(supervisor)).toEqual([]);
  });
  test("serializes concurrent writers and deduplicates a live/turn-boundary alert", async () => {
    const cwd = await directory();
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        notebookAt(cwd).write(supervisor, {
          ...observation,
          session_id: `session-${index}`,
        }),
      ),
    );
    const notebook = notebookAt(cwd);
    const first = await notebook.write(supervisor, { ...observation, alert_id: "one-alert" });
    const second = await notebook.write(supervisor, {
      ...observation,
      alert_id: "one-alert",
      impact: "Final evidence",
    });
    expect(second.id).toBe(first.id);
    await notebook.write(
      supervisor,
      {
        ...observation,
        alert_id: "one-alert",
        suspected_mechanism: "unconfirmed",
        protocol_candidate: false,
      },
      { automatic: true },
    );
    expect((await notebook.read(supervisor)).find((entry) => entry.id === first.id)).toMatchObject({
      suspected_mechanism: "quota exhaustion",
      protocol_candidate: true,
    });
    expect(await notebook.read(supervisor)).toHaveLength(8);
  });
  test("rejects invalid payloads and preserves corrupted notebooks", async () => {
    const notebook = notebookAt(await directory());
    expect(() => notebook.write(supervisor, { ...observation, evidence: [] })).toThrow();
    await notebook.write(supervisor, observation);
    await writeFile(notebook.path, "manual invalid edit");
    await expect(notebook.write(supervisor, observation)).rejects.toThrow(
      "existing contents were preserved",
    );
    expect(await readFile(notebook.path, "utf8")).toBe("manual invalid edit");
  });
  test("new writes enforce brevity while old snapshots remain readable without rewriting", async () => {
    const notebook = notebookAt(await directory());
    for (const changes of [
      { observation: "First. Second. Third." },
      { suspected_mechanism: "First. Second. Third." },
      { impact: "First. Second." },
      { recommendation: "- One\n- Two\n- Three" },
      { evidence: [{ kind: "quote", content: "x".repeat(301) }] },
      { evidence: [{ kind: "quote", content: "1\n2\n3\n4\n5\n6" }] },
      { evidence: [{ kind: "quote", content: "short", metadata: { raw: "x".repeat(2001) } }] },
    ])
      expect(CausalObservationSchema.safeParse({ ...observation, ...changes }).success).toBe(false);
    const legacy = {
      ...observation,
      observation: "x".repeat(16000),
      evidence: [{ kind: "quote", content: "x".repeat(8000) }],
      id: randomUUID(),
      timestamp: new Date().toISOString(),
    };
    await mkdir(join(notebook.path, ".."), { recursive: true });
    const raw = `# Overmind Causal Notebook\n\n\x60\x60\x60json\n${JSON.stringify({ version: 1, entries: [legacy] })}\n\x60\x60\x60\n`;
    await writeFile(notebook.path, raw);
    expect(await notebook.readForOwner()).toEqual([legacy]);
    expect(await readFile(notebook.path, "utf8")).toBe(raw);
  });
  test("aggregation isolates workspace/session and gates protocol promotion on confirmed recurrence", async () => {
    const notebook = notebookAt(await directory());
    const first = await notebook.write(supervisor, {
      ...observation,
      alert_id: "one",
      triggerKey: "contract",
    });
    expect(first).toMatchObject({ occurrence_count: 1, protocol_candidate: false });
    await notebook.write(supervisor, { ...observation, alert_id: "one", triggerKey: "contract" });
    expect((await notebook.read(supervisor))[0].occurrence_count).toBe(1);
    const recurring = await notebook.write(supervisor, {
      ...observation,
      alert_id: "two",
      triggerKey: "contract",
      impact: "Release blocked",
    });
    expect(recurring).toMatchObject({
      id: first.id,
      occurrence_count: 2,
      protocol_candidate: true,
      impact: "Release blocked",
    });
    await notebook.write(supervisor, {
      ...observation,
      session_id: "another-session",
      triggerKey: "contract",
    });
    await notebook.write(supervisor, {
      ...observation,
      workspace_id: "another-workspace",
      triggerKey: "contract",
    });
    expect(await notebook.read(supervisor)).toHaveLength(3);
  });
  test("keeps the notebook out of the project and moves a legacy project notebook", async () => {
    const cwd = await directory();
    const legacy = join(cwd, ".overmind", "notebook.md");
    const entry = { ...observation, id: randomUUID(), timestamp: new Date().toISOString() };
    await mkdir(join(cwd, ".overmind"));
    await writeFile(
      legacy,
      `# Overmind Causal Notebook\n\n\`\`\`json\n${JSON.stringify({ version: 1, entries: [entry] })}\n\`\`\`\n`,
    );
    const notebook = notebookAt(cwd);
    expect(notebook.path.startsWith(join(cwd, "state"))).toBe(true);
    expect(await notebook.readForOwner()).toEqual([entry]);
    await notebook.write(supervisor, { ...observation, session_id: "session-2" });
    await expect(readFile(legacy)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await notebookAt(cwd).read(supervisor)).toHaveLength(2);
  });
  test.each(["overmind-lead", "overmind-peer", "codex", "codex-supervisor"])(
    "denies every operation to %s",
    async (provider) => {
      const notebook = notebookAt(await directory());
      const actor = { provider, agentId: "other" };
      await expect(notebook.read(actor)).rejects.toThrow("OVERMIND_NOTEBOOK_DENIED");
      expect(() => notebook.write(actor, observation)).toThrow("OVERMIND_NOTEBOOK_DENIED");
      expect(() => notebook.update(actor, "id", observation)).toThrow("OVERMIND_NOTEBOOK_DENIED");
      expect(() => notebook.delete(actor, "id")).toThrow("OVERMIND_NOTEBOOK_DENIED");
      const engine = new SkillFilteringEngine({
        lead: { allowed_skills: ["*"], denied_skills: [] },
        peer: { allowed_skills: ["*"], denied_skills: [] },
      });
      for (const tool of NOTEBOOK_TOOLS) {
        expect(engine.isAllowed("supervisor", tool)).toBe(true);
        expect(engine.isAllowed("lead", tool)).toBe(false);
        expect(engine.isAllowed("peer", tool)).toBe(false);
      }
    },
  );
  test.each([
    "# Workspace protocol\n\nPreserve contracts.\n",
    "# Protocol without final newline",
    null,
  ])(
    "generates an applicable candidate only for repeated causal entries across sessions (%s)",
    async (original) => {
      const cwd = await directory();
      const notebook = notebookAt(cwd);
      const actions = createNotebookActions(async () => cwd, join(cwd, "state"));
      const propose = () =>
        actions.get("causal_notebook_propose_protocol")!(supervisor, {
          workspace_id: "project",
          anti_pattern: "waiting",
        });
      await notebook.write(supervisor, observation);
      await notebook.write(supervisor, observation);
      expect(await propose()).toMatchObject({ proposed: false });
      await notebook.write(supervisor, {
        ...observation,
        session_id: "session-2",
        suspected_mechanism: "different cause",
      });
      expect(await propose()).toMatchObject({ proposed: false });
      await notebook.write(supervisor, { ...observation, session_id: "session-3" });
      await notebook.write(supervisor, { ...observation, session_id: "session-3" });
      if (original !== null) await writeFile(join(cwd, "WORKSPACE_PROTOCOL.md"), original);
      const result = (await propose()) as { proposed: boolean; patch: string };
      expect(result.proposed).toBe(true);
      const patchPath = join(cwd, "candidate.patch");
      await writeFile(patchPath, result.patch);
      execFileSync("git", ["apply", "--check", "--no-index", patchPath], { cwd });
      if (original !== null)
        expect(await readFile(join(cwd, "WORKSPACE_PROTOCOL.md"), "utf8")).toBe(original);
      else
        await expect(readFile(join(cwd, "WORKSPACE_PROTOCOL.md"))).rejects.toMatchObject({
          code: "ENOENT",
        });
    },
  );
});

test("real MCP actions persist through service/session reset and reject forged roles", async () => {
  const cwd = await directory();
  const state = await directory();
  let provider = "overmind-supervisor";
  const api = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => ({ agent: { id, provider, archivedAt: null } }),
      }),
    },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => (id === "project" ? { projectRootPath: cwd } : null),
      }),
    },
  } as unknown as PaseoApi;
  const coordinator = new Coordinator({
    paseo: api,
    seats: new SeatStore(join(state, "seats.json")),
    relay: new Relay(),
    tickets: new CreationTickets(),
    detections: new DetectionLog(join(state, "detections.jsonl")),
    repetition: new RepetitionTracker(new SeatStore(join(state, "seats.json"))),
    intents: new IntentStore(join(state, "intent.json")),
    modelFor: async () => "model",
  });
  const accessPath = join(state, "capabilities.json");
  let service = await CapabilityService.open(accessPath, api, coordinator);
  const stale = { overmind_notebook: { type: "http" as const, url: "http://127.0.0.1:1/x" } };
  const { mcpServers, capabilityId } = await service.prepare({
    provider: "overmind-supervisor",
    cwd,
    mcpServers: stale,
  });
  const notebookServer = mcpServers.overmind_notebook as {
    url: string;
    headers: Record<string, string>;
  };
  expect(mcpServers.overmind).toBeDefined();
  expect((await fetch(notebookServer.url)).status).toBe(403);
  await service.bind(capabilityId!, supervisor);
  await expect(
    service.bind(capabilityId!, { ...supervisor, agentId: "another-supervisor" }),
  ).rejects.toThrow("invalid session binding");
  const lead = await service.prepare({ provider: "overmind-lead", cwd, mcpServers: stale });
  expect(lead.mcpServers.overmind_notebook).toBeUndefined();
  expect(lead.mcpServers.overmind).toBeDefined();
  const peer = await service.prepare({ provider: "overmind-peer", cwd, mcpServers: stale });
  expect(peer).toEqual({ mcpServers: {}, capabilityId: null });
  let client = new Client({ name: "notebook-integration", version: "1" });
  const connect = (server: { url: string; headers: Record<string, string> }) =>
    client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: server.headers },
      }),
    );
  try {
    await connect(notebookServer);
    expect((await client.listTools()).tools.map((tool) => tool.name).sort()).toEqual(
      [...NOTEBOOK_TOOLS].sort(),
    );
    const write = await client.callTool({ name: "causal_notebook_write", arguments: observation });
    expect(write.isError).not.toBe(true);
    await client.close();
    await service.close();
    service = await CapabilityService.open(accessPath, api, coordinator);
    client = new Client({ name: "notebook-integration-reset", version: "1" });
    await connect(notebookServer);
    const read = await client.callTool({
      name: "causal_notebook_read",
      arguments: { workspace_id: "project" },
    });
    expect(read.isError).not.toBe(true);
    expect(JSON.parse((read.content as { text: string }[])[0].text)).toHaveLength(1);
    const invalid = await client.callTool({
      name: "causal_notebook_read",
      arguments: { workspace_id: "missing" },
    });
    expect(invalid.isError).toBe(true);
    await client.close();
    client = new Client({ name: "coordination-integration", version: "1" });
    await connect(mcpServers.overmind as { url: string; headers: Record<string, string> });
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toEqual(expect.arrayContaining(["create_agent", "overmind_task_review"]));
    expect(tools).toContain("create_supervisor_wake");
    expect(tools).not.toContain("contract_lock");
    await expect(
      service.bind(capabilityId!, { provider: "overmind-lead", agentId: "lead" }),
    ).rejects.toThrow("DENIED");
    const forgedWake = await client.callTool({
      name: "create_supervisor_wake",
      arguments: { cron: "* * * * *", agentId: "lead", maxRuns: 2 },
    });
    expect(forgedWake.isError).toBe(true);
    await client.close();
    client = new Client({ name: "wake-only", version: "1" });
    expect(() => service.supervisorWakeServer("unbound-agent")).toThrow(
      "bound Supervisor grant required",
    );
    await connect(service.supervisorWakeServer(supervisor.agentId));
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "create_supervisor_wake",
    ]);
    expect(
      (
        await client.callTool({
          name: "create_agent",
          arguments: { prompt: "new Lead", task: "x" },
        })
      ).isError,
    ).toBe(true);
    await client.close();
    for (provider of ["overmind-lead", "overmind-peer"]) {
      client = new Client({ name: "forged-role", version: "1" });
      await expect(connect(notebookServer)).rejects.toThrow();
    }
  } finally {
    await client.close();
    await service.close();
  }
});

test.each(["regex", "hybrid", "semantic"] as const)(
  "five %s occurrences become one debounced entry and replay does not inflate it",
  async (tier) => {
    vi.useFakeTimers();
    const cwd = await directory();
    const { source, api, alert } = sensorFixture(cwd);
    const buffer = new NotebookAlertBuffer();
    const notebook = notebookAt(cwd);
    const save = vi.spyOn(CausalNotebook.prototype, "write");
    try {
      for (let index = 0; index < 5; index++)
        await buffer.capture(
          source,
          `t${index}`,
          alert(`a${index}`, { tier }),
          api,
          join(cwd, "state"),
        );
      await buffer.capture(source, "t4", alert("a4", { tier }), api, join(cwd, "state"));
      expect(await notebook.read(supervisor)).toEqual([]);
      await vi.advanceTimersByTimeAsync(30_000);
      await buffer.flush();
      expect(save).toHaveBeenCalledTimes(1);
      const [entry] = await notebook.read(supervisor);
      expect(entry).toMatchObject({
        occurrence_count: 5,
        protocol_candidate: false,
        supervisor_confirmed: false,
      });
      expect(entry.occurrence_timestamps).toHaveLength(5);
      const raw = await readFile(notebook.path, "utf8");
      expect(JSON.parse(raw.split("```json\n")[1].split("\n```")[0]).entries).toHaveLength(1);
      await notebook.write(supervisor, {
        ...observation,
        workspace_id: "project",
        session_id: "sensor-session",
        triggerKey: entry.triggerKey,
        alert_id: "a4",
      });
      expect((await notebook.read(supervisor))[0]).toMatchObject({
        occurrence_count: 5,
        protocol_candidate: true,
        suspected_mechanism: "quota exhaustion",
      });
      await buffer.capture(source, "t5", alert("a5", { tier }), api, join(cwd, "state"));
      await buffer.flush();
      expect((await notebook.read(supervisor))[0]).toMatchObject({
        occurrence_count: 6,
        protocol_candidate: true,
        suspected_mechanism: "quota exhaustion",
      });
    } finally {
      await buffer.close();
      save.mockRestore();
      vi.useRealTimers();
    }
  },
);

test("routine, low confidence and encoder-fallback alerts never create a notebook", async () => {
  const cwd = await directory();
  const { source, api, alert } = sensorFixture(cwd);
  const buffer = new NotebookAlertBuffer();
  try {
    for (let i = 0; i < 5; i++) {
      await buffer.capture(
        source,
        `t${i}`,
        alert(`low${i}`, { score: 0.79 }),
        api,
        join(cwd, "state"),
      );
      await buffer.capture(
        source,
        `t${i}`,
        alert(`strict${i}`, { score: 0.85 }),
        api,
        join(cwd, "state"),
        0.9,
      );
      await buffer.capture(
        source,
        `t${i}`,
        alert(`routine${i}`, { tier: "regex", patterns: ["status-change"], antiPatterns: [] }),
        api,
        join(cwd, "state"),
      );
      await buffer.capture(
        source,
        `t${i}`,
        alert(`fallback${i}`, { tier: "regex", error: "encoder offline" }),
        api,
        join(cwd, "state"),
      );
    }
    await buffer.flush();
    await expect(readFile(notebookAt(cwd).path)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await buffer.close();
  }
});

test("Supervisor confirmation persists a buffered singleton immediately and preserves pending counts", async () => {
  const cwd = await directory();
  const { source, api, alert } = sensorFixture(cwd);
  const buffer = new NotebookAlertBuffer();
  const actions = createNotebookActions(async () => cwd, join(cwd, "state"), buffer);
  const write = (id: string) =>
    actions.get("causal_notebook_write")!(supervisor, {
      ...observation,
      workspace_id: "project",
      session_id: "sensor-session",
      alert_id: id,
    });
  try {
    await buffer.capture(source, "t1", alert("one"), api, join(cwd, "state"));
    await write("one");
    expect((await notebookAt(cwd).read(supervisor))[0]).toMatchObject({
      occurrence_count: 1,
      supervisor_confirmed: true,
      protocol_candidate: false,
    });
    await buffer.capture(source, "t2", alert("two"), api, join(cwd, "state"));
    await buffer.capture(source, "t3", alert("three"), api, join(cwd, "state"));
    await write("three");
    const entries = await notebookAt(cwd).read(supervisor);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      occurrence_count: 3,
      supervisor_confirmed: true,
      protocol_candidate: true,
    });
  } finally {
    await buffer.close();
  }
});

test("buffer expiry prevents unrelated old signals from creating a false recurrence", async () => {
  vi.useFakeTimers();
  const cwd = await directory();
  const { source, api, alert } = sensorFixture(cwd);
  const buffer = new NotebookAlertBuffer();
  try {
    await buffer.capture(source, "t1", alert("old"), api, join(cwd, "state"));
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await buffer.capture(source, "t2", alert("new"), api, join(cwd, "state"));
    await buffer.flush();
    expect(await notebookAt(cwd).read(supervisor)).toEqual([]);
  } finally {
    await buffer.close();
    vi.useRealTimers();
  }
});

test("aggregation keeps occurrence history bounded and retries a failed buffered write", async () => {
  const cwd = await directory();
  const { source, api, alert } = sensorFixture(cwd);
  const buffer = new NotebookAlertBuffer();
  const write = vi.spyOn(CausalNotebook.prototype, "write");
  try {
    for (let i = 0; i < 25; i++)
      await buffer.capture(source, `t${i}`, alert(`a${i}`), api, join(cwd, "state"));
    write.mockRejectedValueOnce(new Error("disk unavailable"));
    await expect(buffer.flush()).rejects.toThrow("disk unavailable");
    await buffer.flush();
    const [entry] = await notebookAt(cwd).read(supervisor);
    expect(entry.occurrence_count).toBe(25);
    expect(entry.occurrence_ids).toHaveLength(20);
    expect(entry.occurrence_timestamps).toHaveLength(20);
  } finally {
    write.mockRestore();
    await buffer.close();
  }
});

test.each(["regex", "semantic"] as const)(
  "%s alert captures scores and published evidence at a turn boundary",
  async (tier) => {
    const cwd = await directory();
    const source = {
      id: "lead",
      provider: "overmind-lead",
      workspaceId: "project",
      parentAgentId: "supervisor",
      cwd,
      title: "Lead",
    };
    const api = {
      agents: {
        list: async () => ({ entries: [] }),
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              provider: id === "supervisor" ? "overmind-supervisor" : "overmind-lead",
              archivedAt: null,
              persistence: { sessionId: "native-session" },
              labels: { "paseo.parent-agent-id": id === "lead" ? "supervisor" : "" },
            },
          }),
          timeline: {
            append: vi.fn(),
            refetch: async () => ({
              entries: [
                { item: { type: "user_message", text: "Review task" } },
                { item: { type: "reasoning", text: "Provider-published reasoning summary" } },
                {
                  item: {
                    type: "tool_call",
                    callId: "tool-1",
                    name: "git diff",
                    status: "completed",
                    detail: { output: "No diff" },
                  },
                },
                { item: { type: "assistant_message", text: "I'm blocked: repeated waiting" } },
              ],
            }),
          },
        }),
      },
      workspaces: { ref: () => ({ refresh: async () => ({ projectRootPath: cwd }) }) },
    } as unknown as PaseoApi;
    const monitor = new DetectionMonitor();
    const buffer = new NotebookAlertBuffer();
    monitor.on(OVERMIND_EVENT_ALERT, (...args) => buffer.capture(...args, join(cwd, "state")));
    try {
      await monitor.onTurnEnded(
        source,
        "turn-1",
        { kind: "completed" },
        api,
        overmindSettings.schema.parse({ detection: { mode: tier } }),
      );
      expect(await notebookAt(cwd).read(supervisor)).toEqual([]);
      await monitor.onTurnEnded(
        source,
        "turn-2",
        { kind: "completed" },
        api,
        overmindSettings.schema.parse({ detection: { mode: tier } }),
      );
      await buffer.flush();
      const entries = await notebookAt(cwd).read(supervisor);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ session_id: "native-session", protocol_candidate: false });
      expect(entries[0].evidence).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "sensor",
            metadata: expect.objectContaining({ tier, score: 1 }),
          }),
        ]),
      );
      expect(entries[0].evidence).toHaveLength(1);
      expect(entries[0].occurrence_count).toBe(2);
      expect(JSON.stringify(entries[0])).not.toContain("Provider-published reasoning summary");
      expect(monitor.status().alerts).toHaveLength(2);
    } finally {
      monitor.dispose();
      await buffer.close();
    }
  },
);

test.each(["turn-failed", "blocked-handback"])(
  "keeps %s out of the causal notebook",
  async (pattern) => {
    const cwd = await directory();
    const source = {
      id: "lead",
      provider: "overmind-lead",
      workspaceId: "project",
      parentAgentId: "supervisor",
      cwd,
      title: "Lead",
    };
    const ref = vi.fn();
    const buffer = new NotebookAlertBuffer();
    await buffer.capture(
      source,
      "turn-1",
      {
        id: "operational",
        agentId: "lead",
        title: "Lead",
        timestamp: new Date().toISOString(),
        patterns: [pattern],
        antiPatterns: ["loss-of-momentum"],
        tier: "regex",
        score: 1,
        excerpt: "503 service unavailable",
        jev: null,
        error: null,
        supervisorNotified: false,
        supervisorDelivery: { status: "queued", agentId: null, error: null },
      },
      { agents: { ref } } as unknown as PaseoApi,
      join(cwd, "state"),
    );
    expect(ref).not.toHaveBeenCalled();
    expect(await notebookAt(cwd).read(supervisor)).toEqual([]);
    await buffer.close();
  },
);
