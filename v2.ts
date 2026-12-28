import { type Plugin as V1Plugin, type PluginInput, type ToolContext, tool } from "@opencode-ai/plugin";
import type { Plugin as V2 } from "@opencode/plugin";

type LogLevel = "debug" | "info" | "warn" | "error";

// V1 hooks that have no wiring in this adapter; reported at load instead of dropped quietly.
const UNPORTED_V1_HOOKS = [
  "chat.message",
  "chat.params",
  "event",
  "experimental.chat.messages.transform",
  "experimental.session.compacting",
];

function writeLog(level: LogLevel, message: string) {
  if (level === "debug" && process.env.MORPH_DEBUG !== "true") return;
  // console.error, not process.stderr.write: the V2 background service has no stderr reader and a raw write rejects with EPIPE.
  console.error(`[morph] ${level}: ${message}`);
}

/**
 * Runs a V1 plugin's tools and system routing hint on the OpenCode V2 plugin API.
 */
export function adaptV1Plugin(id: string, v1: V1Plugin) {
  const setup: V2.Plugin["setup"] = async (ctx) => {
    const directory = ctx.location.directory;
    const worktree = ctx.location.project.directory;

    // The V1 entry only reads directory, worktree and client.app.log / client.tui.showToast.
    const input = {
      directory,
      worktree,
      client: {
        app: {
          log: async ({ body }: { body: { level: LogLevel; message: string } }) =>
            writeLog(body.level, body.message),
        },
      },
    } as unknown as PluginInput;

    const hooks = await v1(input, ctx.options);
    const definitions = Object.entries(hooks.tool ?? {});

    const described = await Promise.all(
      definitions.map(async ([name, definition]) => {
        const output = { description: definition.description, parameters: {} };
        await hooks["tool.definition"]?.({ toolID: name }, output);
        return { name, definition, description: output.description };
      }),
    );

    await ctx.tool.transform((editor) => {
      for (const { name, definition, description } of described) {
        editor.add({
          name,
          description,
          input: tool.schema.object(definition.args),
          execute: async (args, context) => {
            const v1Context: ToolContext = {
              sessionID: context.sessionID,
              messageID: context.messageID,
              agent: context.agent,
              directory,
              worktree,
              abort: context.signal,
              metadata: () => {},
              ask: async () => {
                throw new Error(`${name}: permission prompts are not available on OpenCode V2`);
              },
            };

            const result = await definition.execute(args as never, v1Context);
            const after = {
              title: "",
              output: typeof result === "string" ? result : result.output,
              metadata: typeof result === "string" ? {} : (result.metadata ?? {}),
            };
            await hooks["tool.execute.after"]?.(
              { tool: name, sessionID: context.sessionID, callID: context.id, args },
              after,
            );

            return {
              content: after.output,
              metadata: after.title ? { ...after.metadata, title: after.title } : after.metadata,
            };
          },
        });
      }
    });

    const executeBefore = hooks["tool.execute.before"];
    if (executeBefore) {
      await ctx.tool.hook("execute.before", async (event) => {
        if (typeof event.input !== "object" || event.input === null) return;
        const output = { args: { ...event.input } };
        await executeBefore({ tool: event.tool, sessionID: event.sessionID, callID: event.id }, output);
        event.input = output.args;
      });
    }

    const systemTransform = hooks["experimental.chat.system.transform"];
    if (systemTransform) {
      await ctx.session.hook("context", async (request) => {
        const before = request.system.map((part) => part.text);
        const output = { system: [...before] };
        await systemTransform({ sessionID: request.sessionID, model: request.model } as never, output);
        for (const text of output.system.slice(before.length)) {
          request.system.push({ type: "text", text });
        }
      });
    }

    const unported = UNPORTED_V1_HOOKS.filter((name) => name in hooks);
    writeLog(
      "info",
      `OpenCode V2 (${ctx.app.version}): registered ${definitions.map(([name]) => name).join(", ") || "no tools"} for ${directory} (project root ${worktree})` +
        (unported.length > 0
          ? `; Morph compaction is not available on OpenCode V2 (V1-only hooks: ${unported.join(", ")})`
          : ""),
    );
  };

  return { id, server: v1, setup };
}
