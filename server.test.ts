import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptV1Plugin } from "./v2.ts";

const PLUGIN_ID = "@morphllm/opencode-morph-plugin";

async function loadV2WithEnv(env: Record<string, string | undefined>) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  try {
    const v1 = await import(`./index.ts?v2-test-${Date.now()}-${Math.random()}`);
    return adaptV1Plugin(PLUGIN_ID, v1.default);
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeV2Context(directory: string, options: Record<string, unknown> = {}) {
  const tools = new Map<string, any>();
  const toolHooks = new Map<string, (input: any) => Promise<void> | void>();
  const sessionHooks = new Map<string, (input: any) => Promise<void> | void>();
  const registration = { dispose: async () => {} };

  const context = {
    app: { name: "opencode", version: "2.2.0", channel: "latest" },
    location: { directory, project: { id: "project", directory, canonical: directory } },
    options,
    tool: {
      transform: async (callback: (editor: any) => void) => {
        callback({ add: (info: any) => tools.set(info.name, info) });
        return registration;
      },
      hook: async (name: string, callback: (input: any) => Promise<void> | void) => {
        toolHooks.set(name, callback);
        return registration;
      },
    },
    session: {
      hook: async (name: string, callback: (input: any) => Promise<void> | void) => {
        sessionHooks.set(name, callback);
        return registration;
      },
    },
  };

  return { context: context as any, tools, toolHooks, sessionHooks };
}

function toolContext(agent = "build") {
  return {
    sessionID: "ses_1",
    messageID: "msg_1",
    agent,
    id: "call_1",
    signal: new AbortController().signal,
    progress: async () => {},
  };
}

describe("OpenCode V2 server entry", () => {
  test("package exports ./server next to the unchanged V1 entry", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "package.json"), "utf-8"));

    expect(pkg.main).toBe("dist/index.js");
    expect(pkg.exports["."]).toBe("./dist/index.js");
    expect(pkg.exports["./server"].default).toBe("./dist/server.js");
  });

  test("default export loads on both hosts: id + setup for V2, server for V1", async () => {
    const [server, v1] = await Promise.all([import("./server.ts"), import("./index.ts")]);

    expect(Object.keys(server)).toEqual(["default"]);
    expect(server.default.id).toBe(PLUGIN_ID);
    expect(typeof server.default.setup).toBe("function");
    expect(server.default.server).toBe(v1.default);
  });

  test("setup registers the Morph tools with standard-schema inputs", async () => {
    const plugin = await loadV2WithEnv({
      MORPH_API_KEY: "sk-test",
      MORPH_EDIT: undefined,
      MORPH_WARPGREP: undefined,
      MORPH_WARPGREP_GITHUB: undefined,
    });
    const { context, tools } = makeV2Context("/tmp/morph-plugin");

    await plugin.setup(context);

    expect([...tools.keys()]).toEqual([
      "morph_edit",
      "warpgrep_codebase_search",
      "warpgrep_github_search",
    ]);

    const edit = tools.get("morph_edit");
    expect(edit.description).toContain("// ... existing code ...");
    expect(edit.description).toContain("Relative paths resolve from the active session directory.");

    const valid = await edit.input["~standard"].validate({
      target_filepath: "a.ts",
      instructions: "I am adding a",
      code_edit: "const a = 1;",
    });
    expect(valid.issues).toBeUndefined();

    const invalid = await edit.input["~standard"].validate({ target_filepath: "a.ts" });
    expect(invalid.issues?.length).toBeGreaterThan(0);
  });

  test("execute.before renames search term aliases so host validation passes", async () => {
    const plugin = await loadV2WithEnv({ MORPH_API_KEY: "sk-test" });
    const { context, tools, toolHooks } = makeV2Context("/tmp/morph-plugin");
    await plugin.setup(context);

    const run = async (tool: string, input: unknown) => {
      const event = { tool, sessionID: "ses_1", id: "call_1", input };
      await toolHooks.get("execute.before")!(event);
      return event.input;
    };

    for (const alias of ["query", "search_string"]) {
      const input = await run("warpgrep_codebase_search", { [alias]: "auth flow" });
      expect(input).toEqual({ search_term: "auth flow" });
      const checked = await tools.get("warpgrep_codebase_search").input["~standard"].validate(input);
      expect(checked.issues).toBeUndefined();
    }

    expect(await run("warpgrep_github_search", { query: "retries", owner_repo: "axios/axios" })).toEqual({
      search_term: "retries",
      owner_repo: "axios/axios",
    });
    expect(await run("warpgrep_codebase_search", { search_term: "a", query: "b" })).toEqual({
      search_term: "a",
      query: "b",
    });
    expect(await run("grep", { query: "auth" })).toEqual({ query: "auth" });
    expect(await run("warpgrep_codebase_search", undefined)).toBeUndefined();
  });

  test("feature flags drop tools on V2 as on V1", async () => {
    const plugin = await loadV2WithEnv({ MORPH_API_KEY: "sk-test", MORPH_EDIT: "false" });
    const { context, tools } = makeV2Context("/tmp/morph-plugin");

    await plugin.setup(context);

    expect(tools.has("morph_edit")).toBe(false);
    expect(tools.has("warpgrep_codebase_search")).toBe(true);
  });

  test("a missing key is reported in descriptions, the routing hint and tool output", async () => {
    const plugin = await loadV2WithEnv({ MORPH_API_KEY: undefined });
    const { context, tools, sessionHooks } = makeV2Context("/tmp/morph-plugin");

    await plugin.setup(context);

    expect(tools.get("warpgrep_codebase_search").description).toContain(
      "Currently unavailable until MORPH_API_KEY is configured.",
    );

    const request = { sessionID: "ses_1", model: {}, system: [] as { type: string; text: string }[] };
    await sessionHooks.get("context")!(request);
    expect(request.system[0]!.text).toContain("MORPH_API_KEY is not configured");

    const result = await tools
      .get("warpgrep_codebase_search")
      .execute({ search_term: "auth flow" }, toolContext());
    expect(result.content).toContain("MORPH_API_KEY not configured");
  });

  test("the apiKey plugin option reaches the V1 entry through ctx.options", async () => {
    const plugin = await loadV2WithEnv({ MORPH_API_KEY: undefined });
    const { context, tools } = makeV2Context("/tmp/morph-plugin", { apiKey: "sk-from-options" });

    await plugin.setup(context);

    expect(tools.get("morph_edit").description).not.toContain("Currently unavailable");
  });

  test("context hook appends the routing hint once as a system text part", async () => {
    const plugin = await loadV2WithEnv({ MORPH_API_KEY: "sk-test" });
    const { context, sessionHooks } = makeV2Context("/tmp/morph-plugin");

    await plugin.setup(context);

    const request = {
      sessionID: "ses_1",
      model: {},
      system: [{ type: "text", text: "base prompt" }],
    };
    await sessionHooks.get("context")!(request);
    await sessionHooks.get("context")!(request);

    expect(request.system).toHaveLength(2);
    expect(request.system[1]).toEqual({
      type: "text",
      text: expect.stringContaining("Morph plugin routing hints:"),
    });
    expect(request.system[1]!.text).toContain("warpgrep_codebase_search");
  });

  test("morph_edit writes into the V2 location directory and returns content + metadata", async () => {
    const directory = mkdtempSync(join(tmpdir(), "morph-v2-"));
    try {
      const plugin = await loadV2WithEnv({ MORPH_API_KEY: "sk-test" });
      const { context, tools } = makeV2Context(directory);
      await plugin.setup(context);

      const result = await tools.get("morph_edit").execute(
        {
          target_filepath: "new.ts",
          instructions: "I am creating a file",
          code_edit: "export const a = 1;\n",
        },
        toolContext(),
      );

      expect(existsSync(join(directory, "new.ts"))).toBe(true);
      expect(readFileSync(join(directory, "new.ts"), "utf-8")).toBe("export const a = 1;\n");
      expect(result.content).toContain("Created new file: new.ts");
      expect(result.metadata).toMatchObject({
        provider: "morph",
        title: "Morph: new.ts (new, 2 lines)",
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("morph_edit stays blocked in readonly agents", async () => {
    const plugin = await loadV2WithEnv({
      MORPH_API_KEY: "sk-test",
      MORPH_ALLOW_READONLY_AGENTS: undefined,
    });
    const { context, tools } = makeV2Context("/tmp/morph-plugin");
    await plugin.setup(context);

    const result = await tools.get("morph_edit").execute(
      { target_filepath: "a.ts", instructions: "I am editing", code_edit: "const a = 1;" },
      toolContext("plan"),
    );

    expect(result.content).toContain("morph_edit is not available in plan mode");
    expect(result.metadata.title).toBe("Morph: blocked (plan mode)");
  });
});
