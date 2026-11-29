import type { Plugin } from "@opencode/plugin";
import MorphPlugin from "./index.js";
import { adaptV1Plugin } from "./v2.js";

// One default export for both hosts: OpenCode V1 prefers the `./server` export and calls `server`, V2 reads `id` + `setup`.
export default adaptV1Plugin("@morphllm/opencode-morph-plugin", MorphPlugin) satisfies Plugin.Plugin;
