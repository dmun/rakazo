import { copyFile, lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { privateProfile } from "../../../cli-models/cli-process.js";
import type { AcpAgentDescriptor } from "../../../runtime/acp/acp-agent.js";
import { MISTRAL_VIBE_CLI_PROVIDER_ID } from "./provider-id.js";

const PROFILE_DIRECTORY = ".rakazo-mistral-vibe";
const PROMPT_ID = "rakazo";

export const MISTRAL_VIBE_SIGN_IN_COMMAND = `VIBE_HOME="$HOME/${PROFILE_DIRECTORY}" vibe-acp --setup`;

/**
 * The profile settings a turn keeps: which models and providers it can run. Everything else, such
 * as hooks, MCP servers, connectors, skills and custom tool permissions, stays out of the bot's
 * turn.
 */
const KEPT_SETTINGS = ["active_model", "providers", "models", "allowed_models"];

/** Profile files holding sign-in state and account caches that Vibe reads from VIBE_HOME. */
const SHARED_PROFILE_FILES = [
  "auth_mechanism.json",
  "oidc_tokens.json",
  ".env",
  "whoami_cache.json",
  "model_catalog_cache.json",
];

/**
 * The turn's config: the profile's model settings, Rakazo's instructions as the whole system
 * prompt, and only the tool server's tools enabled (or all tools disabled when a turn has none).
 * Built-in connectors, project context, telemetry and update checks stay off.
 */
async function mistralVibeConfig(profileConfig: string, toolServer: string): Promise<string> {
  // Loaded only when a Mistral Vibe turn starts.
  const { parse, stringify } = await import("smol-toml");
  const profile = parse(profileConfig);
  const kept = Object.fromEntries(
    KEPT_SETTINGS.flatMap((key) => (key in profile ? [[key, profile[key]]] : [])),
  );
  return stringify({
    ...kept,
    system_prompt_id: PROMPT_ID,
    ...(toolServer
      ? { enabled_tools: [`${toolServer}_*`], enable_mcp: true }
      : { disabled_tools: ["*"], enable_mcp: false }),
    enable_connectors: false,
    include_project_context: false,
    enable_telemetry: false,
    enable_update_checks: false,
    enable_auto_update: false,
    enable_notifications: false,
    enable_otel: false,
    enable_auto_approve: true,
  });
}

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

async function linkProfileFile(source: string, target: string): Promise<void> {
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(source);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isFile()) return;
  if (process.platform === "win32") {
    await copyFile(source, target);
  } else {
    await symlink(source, target);
  }
}

/**
 * Mistral Vibe reads its system prompt and tool filter from VIBE_HOME, so each turn gets a home of
 * its own: the profile's model settings, links to the profile's sign-in and session logs, and
 * Rakazo's instructions as its system prompt. The operator signs in once as the user that runs the
 * Rakazo worker (on macOS and desktop Linux, Vibe also reads its OS keyring OIDC session).
 */
export const mistralVibeAgent: AcpAgentDescriptor = {
  id: MISTRAL_VIBE_CLI_PROVIDER_ID,
  label: "Mistral Vibe",
  command: "vibe-acp",
  acceptsImages: true,
  notInstalled:
    "Mistral Vibe CLI (vibe-acp) is not installed on this server. Install it for the user that runs the Rakazo worker.",
  signIn: `Run \`${MISTRAL_VIBE_SIGN_IN_COMMAND}\` as the user that runs the Rakazo worker.`,
  async launch({ files, instructions, toolServer, env }) {
    const profile = await privateProfile(PROFILE_DIRECTORY, "Mistral Vibe");
    const home = join(files, "vibe-home");
    await mkdir(join(home, "prompts"), { recursive: true, mode: 0o700 });
    let config = "";
    try {
      config = await readFile(join(profile, "config.toml"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeFile(join(home, "config.toml"), await mistralVibeConfig(config, toolServer), {
      mode: 0o600,
    });
    await writeFile(join(home, "prompts", `${PROMPT_ID}.md`), instructions, { mode: 0o600 });
    // Session logs live with the profile so a chat's next turn can reload its session.
    const profileLogs = join(profile, "logs");
    await mkdir(profileLogs, { recursive: true, mode: 0o700 });
    await symlink(profileLogs, join(home, "logs"), "junction");
    for (const file of SHARED_PROFILE_FILES) {
      await linkProfileFile(join(profile, file), join(home, file));
    }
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
        VIBE_HOME: home,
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
