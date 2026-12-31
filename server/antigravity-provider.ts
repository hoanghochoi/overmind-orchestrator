import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { execCommand } from "@getpaseo/plugin/server";
import { runAcpProvider, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderInstallationLaunch,
  ProviderLaunch,
  ProviderMode,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { OVERMIND_PROFILES, type ProfileRole } from "../shared/providers.js";

const legacySession = z.object({
  version: z.literal(1),
  data: z.object({ conversationId: z.string().min(1) }),
});
const systemPromptCapability = z.object({
  antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }),
});

const trailingExecutorError =
  /\n⚠ ((?:agent executor error|failed to construct executor): [^\r\n]+)\n$/;
const standaloneExecutorError =
  /^(?:⚠\ufe0f?\s*)?((?:agent executor error|failed to construct executor): [^\r\n]+)\n?$/;

const builtInCommands = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
]);

type NativeModeMetadata = Pick<ProviderMode, "permissionTier" | "icon" | "isUnattended">;

const nativeModeMetadata = new Map<string, NativeModeMetadata>([
  ["default", { permissionTier: "safe", icon: "Shield" }],
  ["plan", { permissionTier: "safe", icon: "ShieldEllipsis" }],
  ["accept-edits", { permissionTier: "moderate", icon: "ShieldPlus" }],
  ["auto", { permissionTier: "dangerous", isUnattended: false, icon: "ShieldAlert" }],
]);

const fullAccessMode = {
  id: "full-access",
  label: "Full access",
  description: "Approve tool requests without asking.",
  icon: "ShieldOff",
  colorTier: "dangerous",
  permissionTier: "dangerous",
} as const;

const modeMetadataFingerprint = createHash("sha256")
  .update(JSON.stringify([[...nativeModeMetadata.entries()], fullAccessMode]))
  .digest("hex")
  .slice(0, 12);

function decorateModes(modes: readonly ProviderMode[]): ProviderMode[] {
  return modes.map((mode) => {
    const metadata = nativeModeMetadata.get(mode.id);
    return metadata ? { ...mode, ...metadata } : mode;
  });
}

const antigravityTransformer: AcpTransformer = {
  discover(catalog) {
    return { ...catalog, modes: decorateModes(catalog.modes) };
  },
  config(state) {
    return { ...state, modes: decorateModes(state.modes) };
  },
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
  turnEnd({ stopReason, lastAssistantMessage }) {
    if (stopReason !== "end_turn" || !lastAssistantMessage) return null;
    const match =
      trailingExecutorError.exec(lastAssistantMessage) ??
      standaloneExecutorError.exec(lastAssistantMessage);
    return match ? { state: "failed", error: { message: match[1]! } } : null;
  },
  sessionOpen({ persistence, systemPrompt, agentMetadata }) {
    const saved = legacySession.safeParse(persistence);
    return {
      sessionId: saved.success ? saved.data.data.conversationId : undefined,
      metadata:
        systemPrompt && systemPromptCapability.safeParse(agentMetadata).success
          ? { antigravity: { systemPrompt: { append: systemPrompt } } }
          : undefined,
    };
  },
};

const MIN_AGY_VERSION = [1, 5, 1] as const;
const MIN_AGY_VERSION_LABEL = "1.5.1";
const relayedSubagentToolCallId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

function parseSemverTriplet(version: string): readonly [number, number, number] | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isVersionAtLeast(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (actual[index]! !== minimum[index]!) return actual[index]! > minimum[index]!;
  }
  return true;
}

function antigravityLoadReplayEndsAtResponse(
  agentInfo: { name: string; version: string } | null | undefined,
): boolean {
  if (agentInfo?.name !== "Antigravity ACP Server") return false;
  const version = /^(\d+)\.(\d+)\.(\d+)(?:[-+].+)?$/.exec(agentInfo.version);
  if (!version) return false;
  const [, major, minor, patch] = version.map(Number);
  return major! > 1 || (major === 1 && (minor! > 5 || (minor === 5 && patch! >= 15)));
}

async function readAgyVersion(
  launch: Pick<ProviderInstallationLaunch | ProviderLaunch, "command" | "args" | "env">,
): Promise<string | undefined> {
  const acp = launch.args.indexOf("acp");
  const prefix = acp === -1 ? launch.args : launch.args.slice(0, acp);
  const { stdout } = await execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 5000,
    maxBuffer: 8192,
  });
  const firstLine = stdout.trim().split("\n")[0]?.trim();
  return /\b\d+\.\d+\.\d+\S*/.exec(stdout)?.[0] ?? (firstLine || undefined);
}

async function statSignature(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return null;
  }
}

/**
 * Registers an Overmind seat as an ACP plugin provider backed by native `agy acp`.
 *
 * Paseo only activates this provider when `agents.providers[id]` exists without `extends`.
 * Selecting Codex/Claude/OpenCode/Pi sets `extends`, which shadows this registration cleanly.
 */
export function createAntigravitySeatProvider(role: ProfileRole): ProviderRegistration {
  const profile = OVERMIND_PROFILES[role];
  const provider = runAcpProvider({
    id: profile.id,
    label: profile.label,
    description: `${profile.label} (Antigravity ACP)`,
    command: ["agy", "acp", "--agent", profile.id],
    acpOptions: {
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      loadReplayQuietPeriodMs: 200,
      loadReplayEndsAtResponse: antigravityLoadReplayEndsAtResponse,
      includeToolCall: (toolCall) => !relayedSubagentToolCallId.test(toolCall.id),
      deferTurnOnRunningTools: {
        keepsTurnOpen(toolCall) {
          const input = toolCall.input;
          if (typeof input !== "object" || input === null || Array.isArray(input)) return true;
          if (input.IsDaemon === true) return false;
          const recurringSchedule =
            toolCall.name === "schedule" &&
            typeof input.CronExpression === "string" &&
            input.CronExpression.trim().length > 0;
          return !recurringSchedule;
        },
      },
      autoAcceptMode: {
        mode: fullAccessMode,
        nativeMode: "default",
        default: true,
      },
    },
    transformers: [antigravityTransformer],
  });

  return {
    ...provider,
    requiresConfiguration: true,
    async getCatalogCacheKey(options) {
      const key = await provider.getCatalogCacheKey?.(options);
      const binSig = options.launch ? await statSignature(options.launch.command) : null;
      return key ? `overmind-agy:${role}:${modeMetadataFingerprint}:${binSig ?? ""}:${key}` : undefined;
    },
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic: `Install Antigravity CLI ${MIN_AGY_VERSION_LABEL} or later (agy).`,
        };
      }
      let version: string | undefined;
      try {
        version = await readAgyVersion(launch);
      } catch {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install agy ${MIN_AGY_VERSION_LABEL}+.`,
        };
      }
      if (!version) {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install agy ${MIN_AGY_VERSION_LABEL}+.`,
        };
      }
      const parsed = parseSemverTriplet(version);
      if (parsed && !isVersionAtLeast(parsed, MIN_AGY_VERSION)) {
        return {
          available: false,
          diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Update agy.`,
        };
      }
      return { available: true };
    },
  };
}
