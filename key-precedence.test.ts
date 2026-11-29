import { expect, mock, test } from "bun:test";

const keys: string[] = [];
class RecordingClient {
  constructor(options: { apiKey?: string; morphApiKey?: string }) {
    keys.push(options.apiKey ?? options.morphApiKey ?? "");
  }
}

// Its own file so the SDK stub never leaks into index.test.ts.
mock.module("@morphllm/morphsdk", () => ({
  MorphClient: RecordingClient,
  WarpGrepClient: RecordingClient,
  CompactClient: RecordingClient,
}));

test("apiKey plugin option wins over a stale MORPH_API_KEY env var", async () => {
  process.env.MORPH_API_KEY = "sk-stale-env";
  const { default: MorphPlugin } = await import("./index.ts");
  keys.length = 0;

  await MorphPlugin(
    { directory: "/tmp/morph-plugin", worktree: "/tmp/morph-plugin", client: { app: { log: async () => {} } } } as any,
    { apiKey: "sk-from-config" } as any,
  );

  expect(keys.length).toBeGreaterThan(0);
  expect(keys.every((key) => key === "sk-from-config")).toBe(true);
});
