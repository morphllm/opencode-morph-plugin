import { expect, test } from "bun:test";
import { CompactClient } from "@morphllm/morphsdk";

async function importPluginWithEnv(env: Record<string, string | undefined>) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const cacheBuster = `morph-compact-test-${Date.now()}-${Math.random()}`;
    return await import(`./index.ts?${cacheBuster}`);
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function createHooks() {
  const { default: MorphPlugin } = await importPluginWithEnv({
    MORPH_API_KEY: "sk-test-key",
    MORPH_COMPACT: undefined,
    MORPH_COMPACT_PRESERVE_RECENT: "1",
    MORPH_COMPACT_TOKEN_LIMIT: "20000",
  });
  return MorphPlugin({
    directory: "/tmp/morph-plugin",
    worktree: "/tmp/morph-plugin",
    client: {
      app: { log: async () => {} },
      tui: { showToast: async () => {} },
    },
  } as any);
}

test("chat.message matches multiline /morph compact (case-insensitively) and preserves follow-up indentation", async () => {
  const hooks = await createHooks();
  const output = {
    parts: [{ type: "text", text: "/MORPH COMPACT\n    first()\n    second()" }],
  };

  await hooks["chat.message"]?.({ sessionID: "sess-multiline" } as any, output as any);

  expect(output.parts).toHaveLength(1);
  expect(output.parts[0].text).toBe("    first()\n    second()");
});

test("chat.message matches /morph-compact with trailing newline and CRLF", async () => {
  const hooks = await createHooks();

  const crlfOutput = {
    parts: [{ type: "text", text: "  /morph-compact --force\r\nKeep this line\r\nAnd this one" }],
  };
  await hooks["chat.message"]?.({ sessionID: "sess-crlf" } as any, crlfOutput as any);
  expect(crlfOutput.parts[0].text).toBe("Keep this line\r\nAnd this one");

  const trailingNewlineOutput = {
    parts: [{ type: "text", text: "/morph_compact\n   " }],
  };
  await hooks["chat.message"]?.({ sessionID: "sess-trailing" } as any, trailingNewlineOutput as any);
  expect(trailingNewlineOutput.parts[0].text).not.toContain("/morph_compact");

  // Single-character follow-up text is preserved rather than treated as empty.
  const oneCharFollowUp = {
    parts: [{ type: "text", text: "/morph compact\nx" }],
  };
  await hooks["chat.message"]?.({ sessionID: "sess-onechar-followup" } as any, oneCharFollowUp as any);
  expect(oneCharFollowUp.parts).toEqual([{ type: "text", text: "x" }]);
});

test("chat.message ignores /morph compact after leading prose in same part or later text part", async () => {
  const originalCompact = CompactClient.prototype.compact;
  let compactCalls = 0;

  CompactClient.prototype.compact = async function () {
    compactCalls++;
    return {
      output: "compacted",
      messages: [{ role: "user", content: "compacted" }],
      usage: { compression_ratio: 0.5, processing_time_ms: 5, input_tokens: 10, output_tokens: 5 },
    } as any;
  };

  try {
    const hooks = await createHooks();
    const makeTransformMessages = (sessionID: string) => ({
      messages: Array.from({ length: 6 }, (_, idx) => ({
        info: { id: `m-${idx}`, sessionID, role: idx % 2 === 0 ? "user" : "assistant" },
        parts: [{ type: "text", text: `message ${idx} `.repeat(30) }],
      })),
    });

    const singlePart = {
      parts: [{ type: "text", text: "How does\n/morph compact\nwork?" }],
    };
    compactCalls = 0;
    await hooks["chat.message"]?.({ sessionID: "sess-mid" } as any, singlePart as any);
    expect(singlePart.parts[0].text).toBe("How does\n/morph compact\nwork?");
    await hooks["experimental.chat.messages.transform"]?.({} as any, makeTransformMessages("sess-mid") as any);
    expect(compactCalls).toBe(0);

    const multiPart = {
      parts: [
        { type: "text", text: "Intro context" },
        { type: "text", text: "/morph compact\nNext" },
      ],
    };
    await hooks["chat.message"]?.({ sessionID: "sess-multipart-prose" } as any, multiPart as any);
    expect(multiPart.parts).toEqual([
      { type: "text", text: "Intro context" },
      { type: "text", text: "/morph compact\nNext" },
    ]);

    // Single-character leading text part is non-empty prose and prevents matching later parts.
    const oneCharLeadingProse = {
      parts: [
        { type: "text", text: "a" },
        { type: "text", text: "/morph compact\nNext" },
      ],
    };
    await hooks["chat.message"]?.({ sessionID: "sess-onechar-prose" } as any, oneCharLeadingProse as any);
    expect(oneCharLeadingProse.parts).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "/morph compact\nNext" },
    ]);

    // Whitespace-only leading text parts are skipped before checking the command.
    const whitespaceThenCommand = {
      parts: [
        { type: "text", text: "   \n  " },
        { type: "text", text: "/morph compact\n" },
        { type: "text", text: "Continue task" },
      ],
    };
    compactCalls = 0;
    await hooks["chat.message"]?.({ sessionID: "sess-ws-lead" } as any, whitespaceThenCommand as any);
    expect(whitespaceThenCommand.parts).toEqual([
      { type: "text", text: "   \n  " },
      { type: "text", text: "Continue task" },
    ]);
    await hooks["experimental.chat.messages.transform"]?.({} as any, makeTransformMessages("sess-ws-lead") as any);
    expect(compactCalls).toBe(1);

    // Command in the first non-empty text part still drops that part when another text part follows.
    const leadingCommandMultiPart = {
      parts: [
        { type: "text", text: "/morph compact\n" },
        { type: "text", text: "Continue task" },
      ],
    };
    await hooks["chat.message"]?.({ sessionID: "sess-multipart-lead" } as any, leadingCommandMultiPart as any);
    expect(leadingCommandMultiPart.parts).toEqual([{ type: "text", text: "Continue task" }]);
  } finally {
    CompactClient.prototype.compact = originalCompact;
  }
});
