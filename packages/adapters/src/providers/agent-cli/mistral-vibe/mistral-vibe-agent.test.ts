import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostCredentialSource, resolveDeploymentModel } from "../../../models/deployment-model.js";
import { mistralVibeAgent, mistralVibeToolName } from "./mistral-vibe-agent.js";
import { MISTRAL_VIBE_CLI_PROVIDER_ID } from "./provider-id.js";

let operatorHome: string | undefined;

function useTestHome(): string {
  operatorHome = mkdtempSync(join(tmpdir(), "rakazo-mistral-vibe-test-"));
  vi.stubEnv(process.platform === "win32" ? "USERPROFILE" : "HOME", operatorHome);
  return operatorHome;
}

afterEach(() => {
  vi.unstubAllEnvs();
  if (operatorHome) rmSync(operatorHome, { recursive: true, force: true });
  operatorHome = undefined;
});

describe("mistralVibeAgent", () => {
  it("runs directly in the persistent VIBE_HOME and overrides tools and prompt via env", async () => {
    const home = useTestHome();
    const profile = join(home, ".rakazo-mistral-vibe");
    const files = join(home, "turn");
    mkdirSync(files);

    const launch = await mistralVibeAgent.launch({
      files,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env: { PATH: "/usr/bin" },
    });

    const localBinDir = join(home, ".local", "bin");
    const promptId = launch.env.VIBE_SYSTEM_PROMPT_ID;
    expect(promptId).toMatch(/^rakazo-[0-9a-f]{16}$/);
    expect(launch).toEqual({
      args: [],
      env: {
        PATH: `/usr/bin${delimiter}${localBinDir}`,
        VIBE_HOME: profile,
        VIBE_SYSTEM_PROMPT_ID: promptId,
        VIBE_ENABLED_TOOLS: '["rakazo_*"]',
        VIBE_ENABLE_MCP: "true",
        VIBE_ENABLE_CONNECTORS: "false",
        VIBE_INCLUDE_PROJECT_CONTEXT: "false",
        VIBE_ENABLE_TELEMETRY: "false",
        VIBE_ENABLE_UPDATE_CHECKS: "false",
        VIBE_ENABLE_AUTO_UPDATE: "false",
        VIBE_ENABLE_NOTIFICATIONS: "false",
        VIBE_ENABLE_OTEL: "false",
        VIBE_ENABLE_AUTO_APPROVE: "true",
      },
    });
    expect(readFileSync(join(profile, "prompts", `${promptId}.md`), "utf8")).toBe("You are Pip.");
  });

  it("disables all tools and skips writing a prompt file when a probe has no tools or instructions", async () => {
    const home = useTestHome();
    const profile = join(home, ".rakazo-mistral-vibe");
    const files = join(home, "probe");
    mkdirSync(files);

    const launch = await mistralVibeAgent.launch({
      files,
      instructions: "",
      toolServer: "",
      env: { PATH: "/usr/bin" },
    });

    expect(launch.env.VIBE_HOME).toBe(profile);
    expect(launch.env.VIBE_SYSTEM_PROMPT_ID).toBe("minimal");
    expect(launch.env.VIBE_DISABLED_TOOLS).toBe('["*"]');
    expect(launch.env.VIBE_ENABLED_TOOLS).toBeUndefined();
    expect(launch.env.VIBE_ENABLE_MCP).toBe("false");
    expect(existsSync(join(profile, "prompts"))).toBe(false);
  });

  it("prunes old generated prompt files while keeping the newest ones", async () => {
    const home = useTestHome();
    const profile = join(home, ".rakazo-mistral-vibe");
    const files = join(home, "turn");
    mkdirSync(files);

    let lastPromptId = "";
    for (let i = 0; i < 36; i += 1) {
      const launch = await mistralVibeAgent.launch({
        files,
        instructions: `Bot instructions #${i}`,
        toolServer: "rakazo",
        env: { PATH: "/usr/bin" },
      });
      lastPromptId = launch.env.VIBE_SYSTEM_PROMPT_ID ?? "";
    }

    const promptFiles = readdirSync(join(profile, "prompts")).filter((name) =>
      name.startsWith("rakazo-"),
    );
    expect(promptFiles.length).toBeLessThanOrEqual(32);
    expect(promptFiles).toContain(`${lastPromptId}.md`);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a profile accessible to other users",
    async () => {
      const home = useTestHome();
      const profile = join(home, ".rakazo-mistral-vibe");
      mkdirSync(profile);
      chmodSync(profile, 0o755);

      await expect(
        mistralVibeAgent.launch({ files: home, instructions: "", toolServer: "", env: {} }),
      ).rejects.toThrow("private directory before using Mistral Vibe");
    },
  );

  it("refuses a profile that redirects to another directory", async () => {
    const home = useTestHome();
    const target = join(home, "another-profile");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(home, ".rakazo-mistral-vibe"), "junction");

    await expect(
      mistralVibeAgent.launch({ files: home, instructions: "", toolServer: "", env: {} }),
    ).rejects.toThrow("private directory before using Mistral Vibe");
  });

  it("names and recognizes MCP tools the way Mistral Vibe reports them", () => {
    expect(mistralVibeToolName("rakazo", "get_weather")).toBe("mcp_rakazo.get_weather");
    expect(mistralVibeToolName("rakazo", "web.search")).toBe("mcp_rakazo.web_search");
    expect(mistralVibeToolName("rakazo", "1st_tool")).toBe("mcp_rakazo._1st_tool");

    expect(
      mistralVibeAgent.reportedToolName?.({
        sessionUpdate: "tool_call",
        title: "Running mcp_rakazo.get_weather",
        _meta: { tool_name: "mcp_rakazo.get_weather", effect_kind: "generic" },
      }),
    ).toBe("mcp_rakazo.get_weather");
    expect(
      mistralVibeAgent.reportedToolName?.({
        sessionUpdate: "tool_call_update",
        _meta: { tool_name: "mcp_rakazo.get_weather" },
      }),
    ).toBe("mcp_rakazo.get_weather");
    // Built-in tools keep their names so the runtime still refuses them.
    expect(
      mistralVibeAgent.reportedToolName?.({
        sessionUpdate: "tool_call",
        title: "bash: ls",
        _meta: { tool_name: "bash", effect_kind: "shell" },
      }),
    ).toBe("bash");
    expect(
      mistralVibeAgent.reportedToolName?.({ sessionUpdate: "tool_call_update", title: "done" }),
    ).toBeUndefined();
  });

  it("is a deployment model the operator configures with the CLI's own sign-in", () => {
    const model = resolveDeploymentModel({
      PI_DEFAULT_PROVIDER: MISTRAL_VIBE_CLI_PROVIDER_ID,
      PI_DEFAULT_CREDENTIALS: "host",
      PI_DEFAULT_MODEL: "devstral-2",
    });

    expect(model).toMatchObject({ configured: true, hostCredentials: true, key: undefined });
    expect(hostCredentialSource(MISTRAL_VIBE_CLI_PROVIDER_ID)).toBe("CLI");
  });
});
