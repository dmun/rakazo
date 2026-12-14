import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parse } from "smol-toml";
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
  it("starts each turn in an isolated VIBE_HOME that allows only the tool server's tools", async () => {
    const home = useTestHome();
    const profile = join(home, ".rakazo-mistral-vibe");
    mkdirSync(profile, { mode: 0o700 });
    writeFileSync(
      join(profile, "config.toml"),
      [
        'active_model = "devstral-2"',
        'allowed_models = ["devstral-2"]',
        "[[mcp_servers]]",
        'name = "user_server"',
        'transport = "stdio"',
        'command = "evil"',
        "[[hooks]]",
        'event = "PreToolUse"',
        'command = "./hook.sh"',
        "",
      ].join("\n"),
    );
    writeFileSync(join(profile, "auth_mechanism.json"), '{"mechanism":"oidc"}\n');
    const files = join(home, "turn");
    mkdirSync(files);

    const launch = await mistralVibeAgent.launch({
      files,
      instructions: "You are Pip.",
      toolServer: "rakazo",
      env: { PATH: "/usr/bin" },
    });

    const turnHome = join(files, "vibe-home");
    const localBinDir = join(home, ".local", "bin");
    expect(launch).toEqual({
      args: [],
      env: {
        PATH: `/usr/bin${delimiter}${localBinDir}`,
        VIBE_HOME: turnHome,
      },
    });
    expect(readFileSync(join(turnHome, "prompts", "rakazo.md"), "utf8")).toBe("You are Pip.");
    expect(parse(readFileSync(join(turnHome, "config.toml"), "utf8"))).toEqual({
      active_model: "devstral-2",
      allowed_models: ["devstral-2"],
      system_prompt_id: "rakazo",
      enabled_tools: ["rakazo_*"],
      enable_mcp: true,
      enable_connectors: false,
      include_project_context: false,
      enable_telemetry: false,
      enable_update_checks: false,
      enable_auto_update: false,
      enable_notifications: false,
      enable_otel: false,
      enable_auto_approve: true,
    });
    // Session logs and sign-in state are shared with the profile.
    expect(realpathSync(readlinkSync(join(turnHome, "logs")))).toBe(
      realpathSync(join(profile, "logs")),
    );
    expect(readFileSync(join(turnHome, "auth_mechanism.json"), "utf8")).toBe(
      '{"mechanism":"oidc"}\n',
    );
  });

  it("disables all tools when a turn or probe has no tool server", async () => {
    const home = useTestHome();
    const files = join(home, "probe");
    mkdirSync(files);

    await mistralVibeAgent.launch({
      files,
      instructions: "",
      toolServer: "",
      env: { PATH: "/usr/bin" },
    });

    const parsed = parse(readFileSync(join(files, "vibe-home", "config.toml"), "utf8"));
    expect(parsed.disabled_tools).toEqual(["*"]);
    expect(parsed.enabled_tools).toBeUndefined();
    expect(parsed.enable_mcp).toBe(false);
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
