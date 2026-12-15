import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { bestEffort } from "@rakazo/logging";
import { privateProfile } from "../../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import { MISTRAL_VIBE_CLI_PROVIDER_ID } from "./provider-id.js";

const PROFILE_DIRECTORY = ".rakazo-mistral-vibe";
const PROMPT_PREFIX = "rakazo-";
const MAX_PROMPT_FILES = 32;

export const MISTRAL_VIBE_SIGN_IN_COMMAND = `VIBE_HOME="$HOME/${PROFILE_DIRECTORY}" vibe-acp --setup`;

function normalizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_$]/g, "_") || "_";
}

/**
 * Mistral Vibe's unified harness names an MCP server's tool `mcp_<server>.<tool>`, normalizing
 * each segment into an identifier and prefixing a leading digit on the tool name with `_`.
 */
export function mistralVibeToolName(server: string, tool: string): string {
  const normalizedTool = normalizeSegment(tool);
  const toolIdentifier = /^[0-9]/.test(normalizedTool) ? `_${normalizedTool}` : normalizedTool;
  return `mcp_${normalizeSegment(server)}.${toolIdentifier}`;
}

async function writePromptFile(profile: string, instructions: string): Promise<string> {
  const promptsDir = join(profile, "prompts");
  await mkdir(promptsDir, { recursive: true, mode: 0o700 });
  const promptId = `${PROMPT_PREFIX}${createHash("sha256").update(instructions).digest("hex").slice(0, 16)}`;
  const fileName = `${promptId}.md`;
  const target = join(promptsDir, fileName);
  // Write atomically via a unique temp file so concurrent turns never read a partial prompt.
  const temp = join(promptsDir, `.${promptId}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, instructions, { mode: 0o600 });
    await rename(temp, target);
  } catch (error) {
    await bestEffort("remove temporary Mistral Vibe prompt file", unlink(temp));
    throw error;
  }
  await bestEffort("prune old Mistral Vibe prompt files", prunePromptFiles(promptsDir, fileName));
  return promptId;
}

async function prunePromptFiles(promptsDir: string, keepFile: string): Promise<void> {
  const entries = (await readdir(promptsDir)).filter(
    (name) => name.startsWith(PROMPT_PREFIX) && name.endsWith(".md") && name !== keepFile,
  );
  if (entries.length < MAX_PROMPT_FILES) return;
  const timed = await Promise.all(
    entries.map(async (name) => {
      const path = join(promptsDir, name);
      const info = await stat(path);
      return { path, mtimeMs: info.mtimeMs };
    }),
  );
  timed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const stale of timed.slice(MAX_PROMPT_FILES - 1)) {
    await bestEffort("prune old Mistral Vibe prompt file", unlink(stale.path));
  }
}

/**
 * Mistral Vibe keeps its sign-in (`oidc_tokens.json`, `auth_mechanism.json`, or OS keyring) and
 * session logs directly in its persistent profile (`VIBE_HOME`), so token refreshes persist
 * atomically in place even on headless Linux and containers. Per-turn tool filtering, disabled
 * connectors/telemetry, and Rakazo's system prompt are supplied via Vibe's `VIBE_*` environment
 * layer, which overrides `config.toml` per process without mutating profile settings.
 */
export const mistralVibeAgent: AcpAgentDescriptor = {
  id: MISTRAL_VIBE_CLI_PROVIDER_ID,
  label: "Mistral Vibe",
  command: "vibe-acp",
  acceptsImages: true,
  notInstalled:
    "Mistral Vibe CLI (vibe-acp) is not installed on this server. Install it for the user that runs the Rakazo worker.",
  signIn: `Run \`${MISTRAL_VIBE_SIGN_IN_COMMAND}\` as the user that runs the Rakazo worker.`,
  async launch({ instructions, toolServer, env }) {
    const profile = await privateProfile(PROFILE_DIRECTORY, "Mistral Vibe");
    const promptId = instructions ? await writePromptFile(profile, instructions) : "minimal";
    const localBinDir = join(homedir(), ".local", "bin");
    const pathKey =
      process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
    const currentPath = env[pathKey] ?? "";
    const parts = currentPath.split(delimiter).filter(Boolean);
    const nextEnv = parts.includes(localBinDir)
      ? env
      : { ...env, [pathKey]: [...parts, localBinDir].join(delimiter) };
    return {
      args: [],
      env: {
        ...nextEnv,
        VIBE_HOME: profile,
        VIBE_SYSTEM_PROMPT_ID: promptId,
        ...(toolServer
          ? { VIBE_ENABLED_TOOLS: JSON.stringify([`${toolServer}_*`]), VIBE_ENABLE_MCP: "true" }
          : { VIBE_DISABLED_TOOLS: '["*"]', VIBE_ENABLE_MCP: "false" }),
        VIBE_ENABLE_CONNECTORS: "false",
        VIBE_INCLUDE_PROJECT_CONTEXT: "false",
        VIBE_ENABLE_TELEMETRY: "false",
        VIBE_ENABLE_UPDATE_CHECKS: "false",
        VIBE_ENABLE_AUTO_UPDATE: "false",
        VIBE_ENABLE_NOTIFICATIONS: "false",
        VIBE_ENABLE_OTEL: "false",
        VIBE_ENABLE_AUTO_APPROVE: "true",
      },
    };
  },
  toolCallName: mistralVibeToolName,
  // Vibe reports the tool's routed name in `_meta.tool_name` on tool_call, tool_call_update, and
  // permission requests; title is a human summary.
  reportedToolName(update) {
    const meta = update._meta;
    if (
      meta &&
      typeof meta === "object" &&
      typeof (meta as { tool_name?: unknown }).tool_name === "string"
    ) {
      return (meta as { tool_name: string }).tool_name;
    }
    if (typeof update.name === "string") return update.name;
    return update.sessionUpdate === "tool_call" && typeof update.title === "string"
      ? update.title
      : undefined;
  },
};
