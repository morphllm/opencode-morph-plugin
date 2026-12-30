/**
 * OpenCode Morph Plugin v2
 *
 * Integrates Morph SDK for fast apply, WarpGrep codebase search, and shell env.
 * Uses MorphClient for shared config (API key, timeout, retries) across all tools.
 *
 * @see https://docs.morphllm.com/quickstart
 */

import { type Plugin, tool } from "@opencode-ai/plugin";
import { MorphClient, WarpGrepClient, CompactClient } from "@morphllm/morphsdk";
import type { WarpGrepResult, CompactResult } from "@morphllm/morphsdk";
import type { Part, TextPart, ToolPart, Message } from "@opencode-ai/sdk";
import { isAbsolute, resolve as resolvePath } from "node:path";

// API key from MORPH_API_KEY env var, or the `apiKey` plugin option in
// opencode config: `"plugin": [["@morphllm/opencode-morph-plugin", { "apiKey": "sk-..." }]]`.
let MORPH_API_KEY = process.env.MORPH_API_KEY;
const MORPH_API_URL = "https://api.morphllm.com";
const MORPH_TIMEOUT = 30000;
const MORPH_WARP_GREP_TIMEOUT = 60000;
const MORPH_COMPACT_TIMEOUT = 60000;
const GITHUB_RESOLVER_TIMEOUT = 10000;
const GITHUB_REPO_API_URL = "https://api.github.com/repos";
const GITHUB_REPO_SEARCH_URL = "https://api.github.com/search/repositories";
const GITHUB_REPO_SUGGESTION_LIMIT = 5;

// Compaction config — threshold and ratio are user-tunable
// Approximate: ~3 characters per token (rough estimate for threshold math)
const CHARS_PER_TOKEN = 3;

// Compact when effective context reaches this fraction of model's max context window
const COMPACT_CONTEXT_THRESHOLD = parseFloat(
  process.env.MORPH_COMPACT_CONTEXT_THRESHOLD || "0.7",
);

// Number of recent messages to keep uncompacted (full fidelity for the LLM).
// Default 1 = keep only the latest user prompt; compact all prior messages.
const COMPACT_PRESERVE_RECENT = parseInt(
  process.env.MORPH_COMPACT_PRESERVE_RECENT || "1",
  10,
);
const COMPACT_RATIO = parseFloat(
  process.env.MORPH_COMPACT_RATIO || "0.3",
);

// Optional fixed token limit — overrides the percentage-based threshold.
// e.g. MORPH_COMPACT_TOKEN_LIMIT=20000 → compact at 20k tokens regardless of model window
const COMPACT_TOKEN_LIMIT = process.env.MORPH_COMPACT_TOKEN_LIMIT
  ? parseInt(process.env.MORPH_COMPACT_TOKEN_LIMIT, 10)
  : null;

/**
 * Feature flags — users can disable specific capabilities.
 * All default to true (enabled). Set to "false" to disable.
 */
const MORPH_EDIT_ENABLED = process.env.MORPH_EDIT !== "false";
const MORPH_WARPGREP_ENABLED = process.env.MORPH_WARPGREP !== "false";
const MORPH_WARPGREP_GITHUB_ENABLED =
  process.env.MORPH_WARPGREP_GITHUB !== "false";
const MORPH_COMPACT_ENABLED = process.env.MORPH_COMPACT !== "false";

/**
 * Agents that are blocked from using morph_edit by default.
 * Users can override by setting MORPH_ALLOW_READONLY_AGENTS=true
 */
const READONLY_AGENTS = ["plan", "explore"];
const ALLOW_READONLY_AGENTS =
  process.env.MORPH_ALLOW_READONLY_AGENTS === "true";

/** Plugin version */
const PLUGIN_VERSION = "2.0.0";

/**
 * Slash command pattern for manual compaction trigger.
 * Matches `/morph compact`, `/morph-compact`, `/morph_compact` (case-insensitive)
 * at the start of a user message, optionally followed by extra args (ignored).
 */
const MORPH_COMPACT_COMMAND_RE = /^\s*\/morph[\s_-]+compact\b.*$/i;

/** Canonical marker string used for lazy edit placeholders */
const EXISTING_CODE_MARKER = "// ... existing code ...";
const MORPH_ROUTING_HINT_HEADER = "Morph plugin routing hints:";

/**
 * Morph SDK clients (FastApply, WarpGrep, Compact). Built by initMorphClients()
 * once MORPH_API_KEY is known — at module load for the env var, and again at
 * plugin init if the key comes from the plugin options in opencode config.
 */
let morph: MorphClient | null = null;
let warpGrep: WarpGrepClient | null = null;
let compactClient: CompactClient | null = null;

function initMorphClients() {
  if (!MORPH_API_KEY) return;
  morph = new MorphClient({ apiKey: MORPH_API_KEY, timeout: MORPH_TIMEOUT });
  warpGrep = new WarpGrepClient({
    morphApiKey: MORPH_API_KEY,
    morphApiUrl: MORPH_API_URL,
    timeout: MORPH_WARP_GREP_TIMEOUT,
  });
  compactClient = new CompactClient({
    morphApiKey: MORPH_API_KEY,
    morphApiUrl: MORPH_API_URL,
    timeout: MORPH_COMPACT_TIMEOUT,
  });
}

initMorphClients();

/**
 * Model context window size in tokens. Updated from chat.params hook.
 * Default is conservative — actual value captured on first LLM call.
 */
let modelContextTokens = 200_000;

/**
 * Frozen compaction state, PER SESSION.
 *
 * Each session owns its own frozen block. CRITICAL: when a parent session
 * spawns a subagent via the `task` tool, the subagent runs as an independent
 * session with its own messages array and its own (likely empty) compaction
 * history. Before this map existed (v2.0.3 and earlier), `compactionState`
 * was a single module-level let — once the parent compacted, every later
 * LLM call in the same trial process (parent retries AND subagent first
 * calls) hit the same global, so subagents had their tiny messages array
 * "rehydrated" with the parent's frozen block. Result: subagents answered
 * the topic captured in the parent's frozen block instead of their own
 * prompt. Per-session keying eliminates that cross-talk.
 *
 * Once a session's messages are compacted, the result is frozen and reused
 * identically on every subsequent messages.transform call for THAT session.
 * This preserves prompt cache stability (the prefix bytes never change).
 *
 * On re-compaction, the old frozen block is discarded entirely and a new
 * one is built from only the uncompacted messages (never double-compact).
 */
type CompactionState = {
  frozenMessages: { info: Message; parts: Part[] }[];
  compactedUpToIndex: number;
  compactedPrefixKeys: string[];
  frozenChars: number;
};

function getCompactedPrefixKey(m: { info: Message; parts: Part[] }): string {
  const parts = m.parts.map(serializePart).filter((s) => s.length > 0);
  return JSON.stringify([m.info.id, m.info.role, parts]);
}

function hasValidCompactedPrefix(
  messages: { info: Message; parts: Part[] }[],
  state: CompactionState,
): boolean {
  if (messages.length < state.compactedUpToIndex + COMPACT_PRESERVE_RECENT) {
    return false;
  }
  for (let i = 0; i < state.compactedPrefixKeys.length; i++) {
    if (getCompactedPrefixKey(messages[i]!) !== state.compactedPrefixKeys[i]) {
      return false;
    }
  }
  return true;
}
const compactionStateBySession = new Map<string, CompactionState>();

/**
 * When set, the next experimental.chat.messages.transform invocation for
 * that session will bypass the normal char-threshold check and force a
 * compaction. Set by the /morph compact slash command (chat.message hook).
 * Cleared after the next transform attempt, regardless of success/failure.
 *
 * Per-session for the same reason as compactionStateBySession above —
 * a `/morph compact` typed into the parent session must not force the next
 * subagent's first LLM call into a useless compaction attempt.
 */
const forceCompactBySession = new Map<string, true>();

/**
 * Extract sessionID from the transform hook's `output.messages` argument.
 *
 * The plugin API does not pass sessionID into experimental.chat.messages.transform
 * (input is `{}`). Fortunately every SDK Message carries its own sessionID
 * field, so we read it off the first message. Returns null when the array
 * is empty (nothing to compact anyway).
 */
function sessionIDFromMessages(
  messages: { info: Message; parts: Part[] }[],
): string | null {
  const first = messages[0];
  if (!first) return null;
  return (first.info as { sessionID?: string }).sessionID ?? null;
}

const NATIVE_COMPACTION_ARM_TTL_MS = 30_000;
const nativeCompactionArms: number[] = [];

function armNativeCompaction() {
  nativeCompactionArms.push(Date.now());
}

function consumeNativeCompactionArm(): boolean {
  const now = Date.now();

  while (nativeCompactionArms.length > 0) {
    const armedAt = nativeCompactionArms.shift()!;
    if (now - armedAt <= NATIVE_COMPACTION_ARM_TTL_MS) return true;
  }

  return false;
}

/**
 * Normalize code_edit input from LLM tool calls.
 *
 * Agents frequently wrap tool arguments in markdown fences (```lang ... ```).
 * When this is nested inside Morph's <update> XML tag, it confuses the merge
 * model. This function strips a single outer fence pair using line-based parsing.
 */
function normalizeCodeEditInput(codeEdit: string): string {
  const trimmed = codeEdit.trim();
  const lines = trimmed.split("\n");

  if (lines.length < 3) return codeEdit;

  const firstLine = lines[0];
  const lastLine = lines[lines.length - 1];

  if (/^```[\w-]*$/.test(firstLine) && /^```$/.test(lastLine)) {
    return lines.slice(1, -1).join("\n");
  }

  return codeEdit;
}

/**
 * Serialize a Part into a text representation for compaction input.
 * Tool outputs, text, and reasoning are included. Other part types are
 * represented as brief markers to preserve structure without bulk.
 */
function serializePart(part: Part): string {
  switch (part.type) {
    case "text":
      return (part as TextPart).text;
    case "tool": {
      const tp = part as ToolPart;
      const state = tp.state;
      if (state.status === "completed") {
        const inputStr = JSON.stringify(state.input).slice(0, 500);
        const outputStr = (state.output || "").slice(0, 2000);
        return `[Tool: ${tp.tool}] ${inputStr}\nOutput: ${outputStr}`;
      }
      if (state.status === "error") {
        return `[Tool: ${tp.tool}] Error: ${state.error}`;
      }
      return `[Tool: ${tp.tool}] ${state.status}`;
    }
    case "reasoning":
      // PATCH (rate-reasoning): drop reasoning from compaction input.
      // Stale reasoning is the LLM's prior internal monologue — not worth
      // summarizing into the frozen block. Trigger threshold still counts
      // reasoning bytes (see estimateTotalChars).
      return "";
    default:
      return `[${part.type}]`;
  }
}

/**
 * Convert OpenCode messages to the format Morph compact expects.
 */
function messagesToCompactInput(
  messages: { info: Message; parts: Part[] }[],
): { role: string; content: string }[] {
  return messages
    .map((m) => ({
      role: m.info.role,
      content: m.parts
        .map(serializePart)
        .filter((s) => s.length > 0)
        .join("\n"),
    }))
    .filter((m) => m.content.length > 0);
}

/**
 * Estimate total character count across all message parts.
 */
/**
 * Replace the contents of opencode's messages array in place.
 *
 * CRITICAL: opencode's prompt.ts:1566 calls
 *   plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
 * and then reads `msgs` directly afterwards — it ignores the trigger's return
 * value. The hook receives `output = { messages: msgs }` (same array reference).
 *
 * If we reassign `output.messages = newArray`, we break the reference and
 * opencode still sees the original unchanged `msgs`. Compaction silently no-ops:
 * Morph's char count goes down on paper but the LLM keeps receiving the full
 * conversation, with cache.read tokens staying flat across "compactions".
 *
 * We must mutate the original array in place. `splice` with a fresh spread is
 * the cleanest single-statement form; for very large `next` arrays Node's
 * argument stack can blow up, so we fall back to a loop above a safety limit.
 */
function replaceMessages(
  output: { messages: { info: Message; parts: Part[] }[] },
  next: { info: Message; parts: Part[] }[],
): void {
  const SPLICE_SAFE_LIMIT = 50_000;
  if (next.length <= SPLICE_SAFE_LIMIT) {
    output.messages.splice(0, output.messages.length, ...next);
    return;
  }
  output.messages.length = 0;
  for (const m of next) output.messages.push(m);
}

function estimateTotalChars(
  messages: { info: Message; parts: Part[] }[],
): number {
  let total = 0;
  for (const m of messages) {
    for (const part of m.parts) {
      if (part.type === "text") total += (part as TextPart).text.length;
      else if (part.type === "reasoning") {
        // PATCH (rate-reasoning): include reasoning in trigger calculation.
        // Reasoning eats prompt budget on the wire; the trigger threshold
        // must see it even though it's stripped at compaction time.
        total += (part as { text?: string }).text?.length ?? 0;
      } else if (part.type === "tool") {
        const tp = part as ToolPart;
        if (tp.state.status === "completed") {
          total += (tp.state.output || "").length;
          total += JSON.stringify(tp.state.input).length;
        }
    }
  }
  }
  return total;
}

function formatCompressionPercent(result: CompactResult): number {
  return Math.round(result.usage.compression_ratio * 100);
}

function compactResultText(result: CompactResult): string {
  const output = result.output?.trim();
  if (output) return output;

  return result.messages
    .map((message) => `[${message.role}] ${message.content}`)
    .join("\n\n")
    .trim();
}

function buildCompactedSummaryMessages(
  originalMessages: { info: Message; parts: Part[] }[],
  result: CompactResult,
): { info: Message; parts: Part[] }[] {
  if (originalMessages.length === 0) return [];

  const template = originalMessages[0]!;
  const last = originalMessages[originalMessages.length - 1]!;
  const summary = compactResultText(result);

  if (!summary) return [];

  return [
    {
      info: { ...template.info } as Message,
      parts: [
        {
          id: `morph-compact-summary-${template.info.id}-${last.info.id}`,
          sessionID: template.info.sessionID,
          messageID: template.info.id,
          type: "text" as const,
          text: `Morph-compressed conversation history:\n\n${summary}`,
        } as TextPart,
      ],
    },
  ];
}

function resolveSessionFilepath(
  targetFilepath: string,
  sessionDirectory: string,
): string {
  return isAbsolute(targetFilepath)
    ? targetFilepath
    : resolvePath(sessionDirectory, targetFilepath);
}

function resolveSessionRepoRoot(
  sessionDirectory: string,
  sessionWorktree: string,
): string {
  return sessionWorktree || sessionDirectory;
}

function appendRuntimeNotes(description: string, notes: string[]): string {
  if (notes.length === 0) return description;

  return `${description}\n\nRuntime notes:\n${notes.map((note) => `- ${note}`).join("\n")}`;
}

function buildToolRuntimeNotes(toolID: string): string[] {
  switch (toolID) {
    case "morph_edit": {
      const notes = [
        "Relative paths resolve from the active session directory.",
      ];

      if (!ALLOW_READONLY_AGENTS) {
        notes.push(
          `Blocked in readonly agents: ${READONLY_AGENTS.join(", ")}.`,
        );
      }

      if (!MORPH_API_KEY) {
        notes.push("Currently unavailable until MORPH_API_KEY is configured.");
      }

      return notes;
    }

    case "warpgrep_codebase_search": {
      const notes = [
        "Searches the current project worktree, not just the immediate cwd.",
      ];

      if (!MORPH_API_KEY) {
        notes.push("Currently unavailable until MORPH_API_KEY is configured.");
      }

      return notes;
    }

    case "warpgrep_github_search": {
      const notes = [
        "Use this for public GitHub source questions, not the current checked-out repo.",
      ];

      if (!MORPH_API_KEY) {
        notes.push("Currently unavailable until MORPH_API_KEY is configured.");
      }

      return notes;
    }

    default:
      return [];
  }
}

function buildMorphSystemRoutingHint(): string | null {
  if (!MORPH_API_KEY) {
    return [
      MORPH_ROUTING_HINT_HEADER,
      "- Morph remote tools are currently unavailable because MORPH_API_KEY is not configured.",
      "- Use native edit/write/grep tools until Morph credentials are configured.",
    ].join("\n");
  }

  const lines = [MORPH_ROUTING_HINT_HEADER];

  if (MORPH_EDIT_ENABLED) {
    lines.push(
      "- Prefer morph_edit for large or scattered edits inside existing files.",
    );
    lines.push("- Use native edit for small exact replacements.");
    lines.push("- Use write for brand new files.");

    if (!ALLOW_READONLY_AGENTS) {
      lines.push(
        `- morph_edit is blocked in readonly agents: ${READONLY_AGENTS.join(", ")}.`,
      );
    }
  }

  if (MORPH_WARPGREP_ENABLED) {
    lines.push(
      "- Use warpgrep_codebase_search for exploratory local codebase questions.",
    );
  }

  if (MORPH_WARPGREP_GITHUB_ENABLED) {
    lines.push(
      "- Use warpgrep_github_search for public GitHub source questions.",
    );
  }

  return lines.length > 1 ? lines.join("\n") : null;
}

/**
 * Minimal check for a plausible file path on any OS:
 * - at least one path separator (/ or \) OR a dot-extension
 * - not empty / whitespace-only
 */
const PLAUSIBLE_PATH_RE = /[/\\]|\.[\w]+$/;

function isValidContext(ctx: { file: string; content: string }): boolean {
  return Boolean(ctx.file) && PLAUSIBLE_PATH_RE.test(ctx.file) && ctx.content.length > 0;
}

/**
 * Format WarpGrep results for tool output
 */
function formatWarpGrepResult(result: WarpGrepResult): string {
  if (!result.success) {
    return `Search failed: ${result.error || "search returned no error details."}`;
  }

  if (!result.contexts || result.contexts.length === 0) {
    return "No relevant code found. Try rephrasing your search term.";
  }

  const valid = result.contexts.filter(isValidContext);

  if (valid.length === 0) {
    const sample = result.contexts.slice(0, 3).map((c) => c.file);
    return `Search returned malformed file contexts (file values: ${JSON.stringify(sample)}).
Fallback: use \`grep\` + \`read\` for local code search.`;
  }

  const parts: string[] = [];
  parts.push("Relevant context found:");

  for (const ctx of valid) {
    const rangeStr =
      !ctx.lines || ctx.lines === "*"
        ? "*"
        : ctx.lines.map(([s, e]) => `${s}-${e}`).join(",");
    parts.push(`- ${ctx.file}:${rangeStr}`);
  }

  parts.push("\nFile contents:\n");

  for (const ctx of valid) {
    const rangeStr =
      !ctx.lines || ctx.lines === "*"
        ? ""
        : ` lines="${ctx.lines.map(([s, e]) => `${s}-${e}`).join(",")}"`;
    parts.push(`<file path="${ctx.file}"${rangeStr}>`);
    parts.push(ctx.content);
    parts.push("</file>\n");
  }

  return parts.join("\n");
}

const WARPGREP_TOOLS = new Set(["warpgrep_codebase_search", "warpgrep_github_search"]);

// `query` is what models reach for by habit; `search_string` is the name on Morph's MCP server.
const SEARCH_TERM_ALIASES = ["query", "search_string"];

function normalizeSearchTerm(args: Record<string, unknown>) {
  if (args.search_term !== undefined) return;
  const alias = SEARCH_TERM_ALIASES.find((name) => typeof args[name] === "string");
  if (!alias) return;
  args.search_term = args[alias];
  delete args[alias];
}

type PublicRepoContextSearchArgs = {
  search_term: string;
  owner_repo?: string;
  github_url?: string;
  branch?: string;
};

type GitHubRepo = string; // "owner/repo"

type GitHubRepoSuggestion = {
  fullName: string;
  htmlUrl: string;
  description?: string;
  stars: number;
  ownerLogin: string;
  name: string;
};

type GitHubRepoLookupResult =
  | {
      status: "found";
      fullName: string;
      defaultBranch?: string;
      htmlUrl?: string;
    }
  | {
      status: "not_found";
      detail: string;
    }
  | {
      status: "unavailable";
      detail: string;
    };

const GITHUB_OWNER_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function tokenizeSuggestionQuery(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2);
}

function buildGitHubSuggestionQueries(
  repo: GitHubRepo,
  searchTerm: string,
): string[] {
  const [owner, repoName] = repo.split("/");
  const searchTokens = tokenizeSuggestionQuery(searchTerm).slice(0, 3);
  const queries = new Set<string>();

  if (owner) queries.add(`user:${owner}`);
  if (owner && repoName) queries.add(`${repoName} user:${owner}`);
  if (repoName) queries.add(repoName);
  if (searchTokens.length > 0 && repoName) {
    queries.add(`${repoName} ${searchTokens.join(" ")}`);
  }

  return Array.from(queries).slice(0, 4);
}

function formatPublicRepoResolutionFailure(
  repo: GitHubRepo,
  detail?: string,
  suggestions: GitHubRepoSuggestion[] = [],
): string {
  const parts: string[] = [
    `Repository not found: ${repo}\n\nThis repository does not exist or is private. Do NOT keep guessing other repo names.`,
  ];
  if (suggestions.length > 0) {
    const list = suggestions.map((s) => `- ${s.fullName}${s.description ? ` - ${s.description}` : ""}`).join("\n");
    parts.push(`Public repos found under this org:\n${list}\n\nIf one of these looks right, retry with that owner_repo.`);
  }
  parts.push(`If the package or SDK is closed-source or private:\n- Check the ecosystem registry or package page for repository metadata before guessing more names\n- Use the registry that matches the environment: npm for Node/TypeScript, crates.io for Rust, PyPI for Python, pkg.go.dev for Go, etc.\n- The real source repo may be under a different org or name\n- Stop trying variations and report that the source is not publicly available`);
  return parts.join("\n\n");
}

function resolvePublicRepoLocator(
  args: PublicRepoContextSearchArgs,
): { repo: GitHubRepo } | { error: string } {
  const ownerRepo = args.owner_repo?.trim();
  const githubUrl = args.github_url?.trim();

  if (ownerRepo && githubUrl) {
    return {
      error: `Error: Provide either owner_repo or github_url, not both.

Use owner_repo for values like "owner/repo" or github_url for full URLs like "https://github.com/owner/repo".`,
    };
  }

  if (!ownerRepo && !githubUrl) {
    return {
      error: `Error: Missing repository target.

Provide exactly one of:
- owner_repo: "owner/repo"
- github_url: "https://github.com/owner/repo"`,
    };
  }

  if (ownerRepo) {
    if (!GITHUB_OWNER_REPO_PATTERN.test(ownerRepo)) {
      return {
        error: `Error: owner_repo must be a GitHub repository in "owner/repo" format.

Received: "${ownerRepo}"

Examples:
- "owner/repo"
- "org/project"
- "team/package"

If you have a full URL, use github_url instead.`,
      };
    }

    return { repo: ownerRepo };
  }

  let parsed: URL;
  try {
    parsed = new URL(githubUrl!);
  } catch {
    return {
      error: `Error: github_url must be a valid GitHub repository URL.

Received: "${githubUrl}"

Example:
- "https://github.com/owner/repo"`,
    };
  }

  if (!["github.com", "www.github.com"].includes(parsed.hostname)) {
    return {
      error: `Error: github_url must point to github.com.

Received host: "${parsed.hostname}"

Example:
- "https://github.com/owner/repo"`,
    };
  }

  const pathParts = parsed.pathname
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean);

  if (pathParts.length < 2) {
    return {
      error: `Error: github_url must include both owner and repository name.

Received: "${githubUrl}"

Example:
- "https://github.com/owner/repo"`,
    };
  }

  const owner = pathParts[0]!;
  const repoName = pathParts[1]!.replace(/\.git$/, "");
  const canonicalRepo = `${owner}/${repoName}`;

  if (!GITHUB_OWNER_REPO_PATTERN.test(canonicalRepo)) {
    return {
      error: `Error: github_url did not resolve to a valid GitHub owner/repo locator.

Received: "${githubUrl}"`,
    };
  }

  return { repo: canonicalRepo };
}

function githubHeaders(): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    "User-Agent": "@morphllm/opencode-morph-plugin",
  };
}

async function withGitHubTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GITHUB_RESOLVER_TIMEOUT);
  try {
    return await fn(ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function lookupGitHubRepository(
  repo: GitHubRepo,
): Promise<GitHubRepoLookupResult> {
  return withGitHubTimeout(async (signal) => {
    try {
      const response = await fetch(`${GITHUB_REPO_API_URL}/${repo}`, {
        headers: githubHeaders(),
        signal,
      });

      if (response.status === 404) return { status: "not_found", detail: "GitHub repository not found" };
      if (!response.ok) return { status: "unavailable", detail: `GitHub repo lookup failed with status ${response.status}` };

      const body = (await response.json()) as {
        full_name?: string;
        default_branch?: string;
        html_url?: string;
      };

      return {
        status: "found",
        fullName: body.full_name || repo,
        defaultBranch: body.default_branch,
        htmlUrl: body.html_url,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown GitHub repo lookup error";
      return { status: "unavailable", detail: message };
    }
  });
}

async function fetchGitHubRepoSuggestions(
  repo: GitHubRepo,
  searchTerm: string,
): Promise<GitHubRepoSuggestion[]> {
  return withGitHubTimeout(async (signal) => {
    const queries = buildGitHubSuggestionQueries(repo, searchTerm);

    const results = await Promise.all(
      queries.map(async (query) => {
        const url = new URL(GITHUB_REPO_SEARCH_URL);
        url.searchParams.set("q", query);
        url.searchParams.set("sort", "stars");
        url.searchParams.set("order", "desc");
        url.searchParams.set("per_page", String(GITHUB_REPO_SUGGESTION_LIMIT));

        const response = await fetch(url.toString(), { headers: githubHeaders(), signal });
        if (!response.ok) return [];

        const body = (await response.json()) as {
          items?: Array<{
            full_name?: string;
            html_url?: string;
            description?: string | null;
            stargazers_count?: number;
            name?: string;
            owner?: { login?: string };
          }>;
        };

        return (body.items || []).filter(
          (item) => item.full_name && item.html_url && item.name && item.owner?.login,
        );
      }),
    );

    const candidates = new Map<string, GitHubRepoSuggestion>();
    for (const items of results) {
      for (const item of items) {
        if (!candidates.has(item.full_name!)) {
          candidates.set(item.full_name!, {
            fullName: item.full_name!,
            htmlUrl: item.html_url!,
            description: item.description || undefined,
            stars: item.stargazers_count || 0,
            ownerLogin: item.owner!.login!,
            name: item.name!,
          });
        }
      }
    }

    return Array.from(candidates.values()).slice(0, GITHUB_REPO_SUGGESTION_LIMIT);
  });
}

const MorphPlugin: Plugin = async ({ directory, worktree, client }, options) => {
  const log = async (
    level: "debug" | "info" | "warn" | "error",
    message: string,
  ) => {
    try {
      await client.app.log({
        body: {
          service: "morph",
          level,
          message,
        },
      });
    } catch {
      process.stderr.write(`[morph] ${message}\n`);
    }
  };

  const showToast = async (
    variant: "info" | "success" | "warning" | "error",
    message: string,
  ) => {
    try {
      await client.tui?.showToast({
        body: { title: "Morph Compact", message, variant, duration: 2000 },
      });
    } catch {}
  };

  // The configured option beats a stale shell env key; read options, never client.config.get(), which deadlocks host startup.
  if (typeof options?.apiKey === "string" && options.apiKey && options.apiKey !== MORPH_API_KEY) {
    MORPH_API_KEY = options.apiKey;
    initMorphClients();
  }

  if (!MORPH_API_KEY) {
    await log("warn", "MORPH_API_KEY not set - morph tools will be disabled");
  } else {
    const features = [
      MORPH_EDIT_ENABLED && "edit",
      MORPH_WARPGREP_ENABLED && "warpgrep",
      MORPH_WARPGREP_GITHUB_ENABLED && "warpgrep-github",
      MORPH_COMPACT_ENABLED && "compact",
    ].filter(Boolean);
    await log("info", `Plugin v${PLUGIN_VERSION} loaded [${features.join(", ")}]`);
  }

  // Build tool map conditionally based on feature flags
  const tools: Record<string, ReturnType<typeof tool>> = {};

  if (MORPH_EDIT_ENABLED) {
    tools.morph_edit = tool({
        description: `Edit existing files using partial code snippets with "// ... existing code ..." markers. Morph's AI merges your changes into the full file.

WHEN TO USE morph_edit vs edit:
- morph_edit: large files (300+ lines), multiple scattered changes, complex refactoring, whitespace-sensitive edits
- native edit: small exact string replacements, simple renames, single-line fixes (faster, no API call)
- native write: creating new files from scratch

FORMAT — use "// ... existing code ..." to represent unchanged sections:
// ... existing code ...
FIRST_EDIT
// ... existing code ...
SECOND_EDIT
// ... existing code ...

CRITICAL RULES:
- ALWAYS wrap changes with markers at start AND end (omitting markers DELETES surrounding code)
- Include 1-2 unique context lines around each edit to anchor the location precisely
- Write a specific 'instructions' param: "I am adding X to function Y" not "update code"
- Preserve exact indentation
- For deletions: show surrounding context, omit the deleted lines
- Batch multiple edits to the same file in one call

DISAMBIGUATION — when a file has repeated patterns, include enough unique context:
  BAD:  just "return result;" (matches many places)
  GOOD: include the unique function signature above it

FALLBACK: If morph_edit fails (API error, timeout), use the native 'edit' tool with exact oldString/newString matching.`,

        args: {
          target_filepath: tool.schema
            .string()
            .describe("Path of the file to modify"),
          instructions: tool.schema
            .string()
            .describe(
              "Brief first-person description of what you're changing. Used to disambiguate uncertainty in the edit.",
            ),
          code_edit: tool.schema
            .string()
            .describe(
              'The code changes wrapped with "// ... existing code ..." markers for unchanged sections',
            ),
        },

        async execute(args, context) {
          const { target_filepath, instructions, code_edit } = args;
          const normalizedCodeEdit = normalizeCodeEditInput(code_edit);

          // Guard 1: Block readonly agents
          if (
            !ALLOW_READONLY_AGENTS &&
            READONLY_AGENTS.includes(context.agent)
          ) {
            await log(
              "debug",
              `Blocked morph_edit in readonly agent: ${context.agent}`,
            );
            return `Error: morph_edit is not available in ${context.agent} mode.

The ${context.agent} agent is read-only and cannot modify files.

Options:
1. Switch to 'build' mode (Tab key) to make changes
2. Use the native 'edit' tool if permitted by your agent config
3. Set MORPH_ALLOW_READONLY_AGENTS=true to override this restriction`;
          }

          const filepath = resolveSessionFilepath(
            target_filepath,
            directory,
          );

          if (!MORPH_API_KEY) {
            return `Error: MORPH_API_KEY not configured.

To use morph_edit, set the MORPH_API_KEY environment variable.
Get your API key at: https://morphllm.com/dashboard/api-keys

Alternatively, use the native 'edit' tool for this change.`;
          }

          // Read the original file
          let originalCode: string;
          try {
            const file = Bun.file(filepath);
            if (!(await file.exists())) {
              if (!normalizedCodeEdit.includes(EXISTING_CODE_MARKER)) {
                await Bun.write(filepath, normalizedCodeEdit);
                return `Created new file: ${target_filepath}\n\nLines: ${normalizedCodeEdit.split("\n").length}`;
              }
              return `Error: File not found: ${target_filepath}

The file doesn't exist and the code_edit contains lazy markers.
For new files, provide the complete content without "${EXISTING_CODE_MARKER}" markers.`;
            }
            originalCode = await file.text();
          } catch (err) {
            const error = err as Error;
            return `Error reading file ${target_filepath}: ${error.message}`;
          }

          // Guard 2: Pre-flight marker check
          const hasMarkers = normalizedCodeEdit.includes(EXISTING_CODE_MARKER);
          const originalLineCount = originalCode.split("\n").length;

          if (!hasMarkers && originalLineCount > 10) {
            return `Error: Missing "${EXISTING_CODE_MARKER}" markers.

Your code_edit would replace the entire file (${originalLineCount} lines) because it contains no markers.
This is almost certainly unintended and would cause code loss.

To fix, wrap your changes with markers:
${EXISTING_CODE_MARKER}
YOUR_CHANGES_HERE
${EXISTING_CODE_MARKER}

If you truly want to replace the entire file, use the 'write' tool instead.`;
          }

          if (!hasMarkers && originalLineCount > 3) {
            await log(
              "warn",
              `No markers in code_edit for ${target_filepath} (${originalLineCount} lines). Proceeding with full replacement.`,
            );
          }

          // Call Morph SDK to merge the edit
          const startTime = Date.now();
          const result = await morph!.fastApply.applyEdit(
            {
              originalCode,
              codeEdit: normalizedCodeEdit,
              instruction: instructions,
              filepath: target_filepath,
            },
            {
              morphApiUrl: MORPH_API_URL,
              generateUdiff: true,
            },
          );
          const apiDuration = Date.now() - startTime;

          if (!result.success || !result.mergedCode) {
            return `Morph API failed: ${result.error}

Suggestion: Try using the native 'edit' tool instead with exact string replacement.
The edit tool requires matching the exact text in the file.`;
          }

          const mergedCode = result.mergedCode;

          // Guard 3: Marker leakage detection
          const originalHadMarker = originalCode.includes(EXISTING_CODE_MARKER);
          if (
            hasMarkers &&
            !originalHadMarker &&
            mergedCode.includes(EXISTING_CODE_MARKER)
          ) {
            await log(
              "warn",
              `Marker leakage detected in merged output for ${target_filepath}`,
            );
            return `Morph API produced unsafe output for ${target_filepath}.

Detected placeholder marker text ("${EXISTING_CODE_MARKER}") in merged output.
This means the merge model treated markers as literal code instead of expanding them.

No file changes were written.

Options:
1. Retry with more concrete surrounding context in code_edit
2. Use the native 'edit' tool for exact string replacement
3. Break the change into smaller, more targeted edits`;
          }

          // Guard 4: Catastrophic truncation detection
          const mergedLineCount = mergedCode.split("\n").length;
          const charLoss =
            (originalCode.length - mergedCode.length) / originalCode.length;
          const lineLoss =
            (originalLineCount - mergedLineCount) / originalLineCount;

          if (hasMarkers && charLoss > 0.6 && lineLoss > 0.5) {
            await log(
              "warn",
              `Catastrophic truncation detected for ${target_filepath}: ${Math.round(charLoss * 100)}% char loss, ${Math.round(lineLoss * 100)}% line loss`,
            );
            return `Morph API produced a potentially destructive merge for ${target_filepath}.

Original: ${originalLineCount} lines (${originalCode.length} chars)
Merged:   ${mergedLineCount} lines (${mergedCode.length} chars)
Loss:     ${Math.round(charLoss * 100)}% characters, ${Math.round(lineLoss * 100)}% lines

Because markers were provided, this large shrink is likely unintended.
No file changes were written.

Options:
1. Retry with more precise anchors in code_edit
2. Use the native 'edit' tool for exact string replacement
3. Break the change into smaller edits`;
          }

          // Write the merged result
          try {
            await Bun.write(filepath, mergedCode);
          } catch (err) {
            const error = err as Error;
            return `Error writing file ${target_filepath}: ${error.message}`;
          }

          // Use SDK-provided diff and change stats
          const udiff = result.udiff || "No changes detected";
          const { linesAdded, linesRemoved } = result.changes;
          const originalLines = originalCode.split("\n").length;
          const mergedLines = mergedCode.split("\n").length;

          return `Applied edit to ${target_filepath}

+${linesAdded} -${linesRemoved} lines | ${originalLines} -> ${mergedLines} total | ${apiDuration}ms

\`\`\`diff
${udiff.slice(0, 3000)}${udiff.length > 3000 ? "\n... (truncated)" : ""}
\`\`\``;
        },
    });
  }

  if (MORPH_WARPGREP_ENABLED) {
    tools.warpgrep_codebase_search = tool({
        description: `Fast agentic codebase search. Uses ripgrep, file reading, and directory listing across multiple turns to find relevant code contexts.

Use this for exploratory searches like "Find the authentication flow", "How does error handling work", "Where is the database connection configured". Returns relevant file sections with line numbers.

For exact keyword searches (specific function names, variable names), prefer grep/ripgrep directly.`,

        args: {
          search_term: tool.schema
            .string()
            .describe(
              "Natural language search query describing what to find in the codebase",
            ),
        },

        async execute(args, context) {
          if (!MORPH_API_KEY) {
            return `Error: MORPH_API_KEY not configured.

To use warpgrep_codebase_search, set the MORPH_API_KEY environment variable.
Get your API key at: https://morphllm.com/dashboard/api-keys`;
          }

          const startTime = Date.now();

          try {
            const generator = warpGrep!.execute({
              searchTerm: args.search_term,
              repoRoot: resolveSessionRepoRoot(
                directory,
                worktree,
              ),
              streamSteps: true,
            });

            let turnCount = 0;
            let result: WarpGrepResult;

            for (;;) {
              const { value, done } = await generator.next();
              if (done) {
                // Bun: morphsdk's async generator returns an unawaited Promise
                // from processAgentResult() via `return promise`. Node.js
                // auto-awaits it per spec, but Bun does not. Explicitly await
                // so the resolved WarpGrepResult is used instead of a Promise.
                result = await value as WarpGrepResult;
                break;
              }
              turnCount = value.turn;
              await log(
                "debug",
                `WarpGrep turn ${value.turn}: ${value.toolCalls?.map((tc: { name: string }) => tc.name).join(", ") ?? "..."}`,
              );
            }

            const duration = Date.now() - startTime;
            const contextCount = result.contexts?.length ?? 0;

            await log(
              "info",
              `WarpGrep: ${contextCount} contexts in ${turnCount} turns (${duration}ms)`,
            );

            return formatWarpGrepResult(result);
          } catch (err) {
            const error = err as Error;
            const duration = Date.now() - startTime;
            await log(
              "error",
              `WarpGrep failed after ${duration}ms: ${error.message}`,
            );
            return `WarpGrep search failed: ${error.message}

Try rephrasing your search term or using grep for exact keyword searches.`;
          }
        },
    });
  }

  if (MORPH_WARPGREP_GITHUB_ENABLED) {
    tools.warpgrep_github_search = tool({
        description: `Grounded code context search for public GitHub repositories. Uses Morph's hosted WarpGrep to search indexed public repos without cloning them locally.

PREFER this tool over web search or docs fetching when the question is about how an open-source library or SDK works internally. If the user asks how something works in a library or package from any ecosystem, find its GitHub repo and search it here instead of fetching docs URLs.

Use this when:
- User asks how an external library/SDK works (auth, retries, sessions, internals)
- You need to understand implementation details of any open-source dependency
- Docs URLs are failing or returning 404s — search the source instead
- User asks about a framework or tool they didn't provide a repo for — infer the canonical GitHub repo from the matching ecosystem (npm, crates.io, PyPI, pkg.go.dev, etc.) before guessing owner/repo variants

This tool is for public remote repos. For the current checked-out workspace, use warpgrep_codebase_search instead.

Provide exactly one repository locator:
- owner_repo: "owner/repo"
- github_url: "https://github.com/owner/repo"`,

        args: {
          search_term: tool.schema
            .string()
            .describe(
              "Natural language query describing what to find or understand in the public repository",
            ),
          owner_repo: tool.schema
            .string()
            .optional()
            .describe(
              'GitHub repository in "owner/repo" format, for example "owner/repo"',
            ),
          github_url: tool.schema
            .string()
            .optional()
            .describe(
              'Full GitHub repository URL, for example "https://github.com/owner/repo"',
            ),
          branch: tool.schema
            .string()
            .optional()
            .describe(
              "Optional branch name to search instead of the repository default branch",
            ),
        },

        async execute(args) {
          if (!MORPH_API_KEY) {
            return `Error: MORPH_API_KEY not configured.

To use warpgrep_github_search, set the MORPH_API_KEY environment variable.
Get your API key at: https://morphllm.com/dashboard/api-keys`;
          }

          const locator = resolvePublicRepoLocator(args);
          if ("error" in locator) {
            return locator.error;
          }
          const repo = locator.repo;

          const startTime = Date.now();
          const repoLookup = await lookupGitHubRepository(repo);

          if (repoLookup.status === "not_found") {
            const suggestions = await fetchGitHubRepoSuggestions(repo, args.search_term).catch(() => []);
            return formatPublicRepoResolutionFailure(repo, repoLookup.detail, suggestions);
          }

          if (repoLookup.status === "unavailable") {
            await log("warn", `GitHub repo lookup unavailable for ${repo}: ${repoLookup.detail}`);
          }

          try {
            const result = await warpGrep!.searchGitHub({
              searchTerm: args.search_term,
              github: repo,
              branch: args.branch,
            });

            const duration = Date.now() - startTime;
            const contextCount = result.contexts?.length ?? 0;

            await log("info", `Public repo context: ${repo} → ${contextCount} contexts (${duration}ms)`);

            if (!result.success) {
              const suggestions = await fetchGitHubRepoSuggestions(repo, args.search_term).catch(() => []);
              return formatPublicRepoResolutionFailure(repo, result.error, suggestions);
            }

            return `Repository: ${repo}\n\n${formatWarpGrepResult(result)}`;
          } catch (err) {
            const error = err as Error;
            const duration = Date.now() - startTime;
            await log("error", `Public repo context search failed for ${repo} after ${duration}ms: ${error.message}`);
            const suggestions = await fetchGitHubRepoSuggestions(repo, args.search_term).catch(() => []);
            return formatPublicRepoResolutionFailure(repo, error.message, suggestions);
          }
        },
    });
  }

  // Build hooks object, conditionally including compaction hooks
  const hooks: Record<string, any> = {
    tool: tools,
  };

  // V2 validates after this hook; V1 never validates and only sees in-place changes.
  hooks["tool.execute.before"] = async (input: any, output: any) => {
    if (WARPGREP_TOOLS.has(input.tool)) normalizeSearchTerm(output.args);
  };

  hooks["tool.definition"] = async (input: any, output: any) => {
    const notes = buildToolRuntimeNotes(input.toolID);
    if (notes.length === 0) return;

    output.description = appendRuntimeNotes(output.description, notes);
  };

  const systemRoutingHint = buildMorphSystemRoutingHint();
  if (systemRoutingHint) {
    hooks["experimental.chat.system.transform"] = async (
      _input: any,
      output: any,
    ) => {
      const alreadyPresent = output.system.some((entry: string) =>
        entry.includes(MORPH_ROUTING_HINT_HEADER),
      );
      if (!alreadyPresent) {
        output.system.push(systemRoutingHint);
      }
    };
  }

  // Customize tool output display in TUI
  hooks["tool.execute.after"] = async (input: any, output: any) => {
      const morphMeta = { ...output.metadata, provider: "morph", version: PLUGIN_VERSION };

      if (input.tool === "morph_edit") {
        const fileMatch = output.output.match(/Applied edit to (.+?)\n/);
        const statsMatch = output.output.match(/\+(\d+) -(\d+) lines/);
        const timingMatch = output.output.match(/\| (\d+)ms/);
        const createdMatch = output.output.match(/Created new file: (.+?)\n/);
        const linesMatch = output.output.match(/Lines: (\d+)/);
        const errorMatch = output.output.match(/^Error:/);
        const blockedMatch = output.output.match(
          /not available in (.+?) mode/,
        );
        const apiFailMatch = output.output.match(/^Morph API failed:/);
        const unsafeMatch = output.output.match(
          /^Morph API produced unsafe output for (.+?)\./,
        );
        const truncationMatch = output.output.match(
          /^Morph API produced a potentially destructive merge for (.+?)\./,
        );

        if (createdMatch) {
          const lines = linesMatch?.[1] || "?";
          output.title = `Morph: ${createdMatch[1]} (new, ${lines} lines)`;
        } else if (fileMatch && statsMatch) {
          const timing = timingMatch ? ` (${timingMatch[1]}ms)` : "";
          output.title = `Morph: ${fileMatch[1]} +${statsMatch[1]}/-${statsMatch[2]}${timing}`;
        } else if (unsafeMatch) {
          output.title = `Morph: blocked (marker leakage) ${unsafeMatch[1]}`;
        } else if (truncationMatch) {
          output.title = `Morph: blocked (truncation) ${truncationMatch[1]}`;
        } else if (blockedMatch) {
          output.title = `Morph: blocked (${blockedMatch[1]} mode)`;
        } else if (apiFailMatch) {
          output.title = `Morph: API failed`;
        } else if (errorMatch) {
          output.title = `Morph: failed`;
        }

        output.metadata = morphMeta;
      }

      if (input.tool === "warpgrep_codebase_search") {
        const fileMatches = output.output.match(/<file path="[^"]+"/g);
        const failMatch = output.output.match(
          /^(Search failed|WarpGrep search failed):/,
        );
        const noResultMatch = output.output.match(/^No relevant code found/m);

        if (failMatch) {
          output.title = "WarpGrep: search failed";
        } else if (noResultMatch) {
          output.title = "WarpGrep: no results";
        } else if (fileMatches) {
          output.title = `WarpGrep: ${fileMatches.length} contexts`;
        }

        output.metadata = morphMeta;
      }

      if (input.tool === "warpgrep_github_search") {
        const repoMatch = output.output.match(/^Repository: (.+?)$/m);
        const fileMatches = output.output.match(/<file path="[^"]+"/g);
        const repo = repoMatch?.[1];

        if (output.output.match(/^Repository resolution failed/m)) {
          output.title = repo ? `Public repo: unresolved (${repo})` : "Public repo: unresolved";
        } else if (output.output.match(/^Public repo context search failed/)) {
          output.title = repo ? `Public repo: failed (${repo})` : "Public repo: search failed";
        } else if (output.output.match(/^Repository: .+\n\nNo relevant code found/m)) {
          output.title = repo ? `Public repo: no results (${repo})` : "Public repo: no results";
        } else if (fileMatches) {
          output.title = repo
            ? `Public repo: ${repo} (${fileMatches.length} contexts)`
            : `Public repo: ${fileMatches.length} contexts`;
        }

        output.metadata = morphMeta;
      }
  };

  if (MORPH_COMPACT_ENABLED) {
    // Slash command: detect `/morph compact` in the latest user message,
    // strip it, arm force-compact flag, and rewrite the user text so the LLM
    // treats this turn as a no-op (don't write a summary or any reply).
    hooks["chat.message"] = async (input: any, output: any) => {
      if (!Array.isArray(output?.parts)) return;
      let triggered = false;
      let stripIndex = -1;
      for (let i = 0; i < output.parts.length; i++) {
        const part = output.parts[i];
        if (part?.type !== "text" || typeof part.text !== "string") continue;
        if (!MORPH_COMPACT_COMMAND_RE.test(part.text)) continue;
        triggered = true;
        const rest = part.text.replace(MORPH_COMPACT_COMMAND_RE, "").trimStart();
        if (rest.length > 0) {
          // Preserve any extra user text typed after the command on later lines.
          part.text = rest;
        } else {
          // Mark for removal — keep silent placeholder only if removing would
          // leave zero text parts (some backends choke on empty user turns).
          stripIndex = i;
        }
      }
      if (triggered && stripIndex >= 0) {
        const otherTextParts = output.parts.filter(
          (p: any, i: number) =>
            i !== stripIndex && p?.type === "text" && typeof p.text === "string" && p.text.trim().length > 0,
        );
        if (otherTextParts.length > 0) {
          // Other text exists — drop the command part entirely.
          output.parts.splice(stripIndex, 1);
        } else {
          // No other text — leave a silent placeholder that explicitly tells the
          // LLM not to respond. Phrased as a system-style internal directive so
          // the model treats it as a no-op rather than a "summarize" instruction.
          output.parts[stripIndex].text =
            "[internal: Morph compaction triggered in background. This is not a request; do not respond.]";
        }
      }
      if (triggered) {
        // Arm the force-compact flag for THIS session only. Subagents must
        // not be forced into compaction by a /morph compact typed in the
        // parent session.
        const sid = typeof input?.sessionID === "string" ? input.sessionID : null;
        if (sid) {
          forceCompactBySession.set(sid, true);
          await log("info", `Slash command /morph compact detected — forcing compaction on next LLM call (session ${sid}).`);
        } else {
          await log("warn", "Slash command /morph compact detected but no sessionID in chat.message input; force flag NOT armed.");
        }
        await showToast("info", "Morph: manual compaction armed for next turn");
      }
    };

    // OpenCode finished its own native compaction for a session — that
    // session's frozen block is now stale. Drop it (and any expired
    // native-compaction arms) so the next turn rebuilds from the freshly
    // summarized history. Keyed by session so sibling sessions keep theirs.
    hooks.event = async ({ event }: any) => {
      if (event?.type !== "session.compacted") return;
      const sid = event.properties?.sessionID;
      if (sid) compactionStateBySession.delete(sid);
      nativeCompactionArms.length = 0;
      await log(
        "info",
        `OpenCode native compaction completed${sid ? ` (session ${sid})` : ""}; cleared Morph transient compaction state.`,
      );
    };

    // Capture model context window from chat.params (fires every LLM call)
    hooks["chat.params"] = async (input: any) => {
      //chat.params CALLED: model=${input.model?.id}, context=${input.model?.limit?.context}`);
      if (input.model?.limit?.context) {
        modelContextTokens = input.model.limit.context;
      }
    };

    // Compaction: current OpenCode calls this during native session compaction.
    // When armed by experimental.session.compacting, Morph reduces the selected
    // history to a single summary before OpenCode writes its persisted summary.
    // The fallback path below preserves the older proactive/frozen behavior for
    // OpenCode versions that call this hook before normal LLM turns.
    hooks["experimental.chat.messages.transform"] = async (_input: any, output: any) => {
      if (!MORPH_API_KEY) return;

      const messages = output.messages;
      const sessionID = sessionIDFromMessages(messages);
      const nativeCompaction = consumeNativeCompactionArm();

      if (nativeCompaction) {
        const compactInput = messagesToCompactInput(messages);
        if (compactInput.length === 0) {
          await log(
            "debug",
            "Native compaction: selected history had no compactable text; using OpenCode compaction unchanged.",
          );
          return;
        }

        await log(
          "info",
          `Native compaction: compressing ${messages.length} selected messages (${estimateTotalChars(messages)} chars) before OpenCode writes its persisted summary.`,
        );

        try {
          const result = await compactClient!.compact({
            messages: compactInput,
            compressionRatio: COMPACT_RATIO,
            preserveRecent: 0,
          });

          const compacted = buildCompactedSummaryMessages(messages, result);
          if (compacted.length === 0) {
            await log(
              "warn",
              "Native compaction: Morph returned an empty summary; using OpenCode compaction unchanged.",
            );
            return;
          }

          const compactedChars = estimateTotalChars(compacted);
          replaceMessages(output, compacted);
          if (sessionID) compactionStateBySession.delete(sessionID);

          await log(
            "info",
            `Native compaction: Morph compressed ${messages.length} messages -> ${compacted.length} summary (${compactedChars} chars). Ratio: ${formatCompressionPercent(result)}% kept (${result.usage.processing_time_ms}ms)`,
          );
          await showToast(
            "success",
            `Prepared OpenCode compaction with Morph (${formatCompressionPercent(result)}% kept) | ${result.usage.processing_time_ms}ms`,
          );
        } catch (err) {
          await log(
            "warn",
            `Native compaction: Morph compact failed: ${(err as Error).message}. Using OpenCode compaction unchanged.`,
          );
        }
        return;
      }

      // The threshold/frozen path keys all state by session. Without a
      // sessionID we cannot safely touch compactionStateBySession, so we
      // degrade to "do nothing" — strictly better than reading another
      // session's state. (Native compaction above already ran if armed.)
      if (!sessionID) return;

      let compactionState = compactionStateBySession.get(sessionID) ?? null;
      if (compactionState && !hasValidCompactedPrefix(messages, compactionState)) {
        compactionStateBySession.delete(sessionID);
        compactionState = null;
      }
      const forceCompact = forceCompactBySession.has(sessionID);
      if (forceCompact) forceCompactBySession.delete(sessionID);

      // Approximate char threshold — fixed token limit takes precedence
      const charThreshold = COMPACT_TOKEN_LIMIT
        ? COMPACT_TOKEN_LIMIT * CHARS_PER_TOKEN
        : modelContextTokens * COMPACT_CONTEXT_THRESHOLD * CHARS_PER_TOKEN;

      const totalChars = estimateTotalChars(messages);
      const estTokens = Math.round(totalChars / CHARS_PER_TOKEN);

      await log(
        "debug",
        `messages.transform: session=${sessionID} ${messages.length} msgs, ${totalChars} chars (~${estTokens} tokens), threshold=${charThreshold} chars (~${Math.round(charThreshold / CHARS_PER_TOKEN)} tokens), hasFrozen=${!!compactionState}, tokenLimit=${COMPACT_TOKEN_LIMIT ?? "auto"}, modelCtx=${modelContextTokens}, force=${forceCompact}`,
      );

      // Need at least preserve + 1 messages (something to compact + preserved recent)
      if (messages.length <= COMPACT_PRESERVE_RECENT) {
        //Skipping compact: only ${messages.length} messages (need > ${COMPACT_PRESERVE_RECENT})`);
        return;
      }

      if (compactionState) {
        // We have a frozen block from a previous compaction.
        // Messages after the compaction boundary are uncompacted.
        const uncompacted = messages.slice(compactionState.compactedUpToIndex);
        const effectiveChars = compactionState.frozenChars + estimateTotalChars(uncompacted);

        await log(
          "debug",
          `Re-compact check: frozenChars=${compactionState.frozenChars}, uncompacted=${uncompacted.length} msgs (${estimateTotalChars(uncompacted)} chars), effective=${effectiveChars}, threshold=${charThreshold}`,
        );

        if (effectiveChars < charThreshold && !forceCompact) {
          // Under threshold — reuse frozen block as-is (stable prefix = cache hit)
          const before = messages.length;
          replaceMessages(output, [...compactionState.frozenMessages, ...uncompacted]);
          await log(
            "debug",
            `Under threshold — reusing frozen block. Messages: ${before} → ${output.messages.length}`,
          );
          return;
        }

        // Over threshold again — discard old frozen block, compact only the
        // uncompacted messages (never double-compact).
        if (uncompacted.length <= COMPACT_PRESERVE_RECENT) {
          replaceMessages(output, [...compactionState.frozenMessages, ...uncompacted]);
          await log("debug", `Cannot re-compact: only ${uncompacted.length} uncompacted messages (need > ${COMPACT_PRESERVE_RECENT})`);
          return;
        }

        const toCompact = uncompacted.slice(0, -COMPACT_PRESERVE_RECENT);
        const recent = uncompacted.slice(-COMPACT_PRESERVE_RECENT);

        const compactInput = messagesToCompactInput(toCompact);
        if (compactInput.length === 0) {
          replaceMessages(output, [...compactionState.frozenMessages, ...uncompacted]);
          return;
        }

        await log("info", `Re-compacting ${toCompact.length} messages (${estimateTotalChars(toCompact)} chars), keeping ${recent.length} recent...`);

        try {
          const result = await compactClient!.compact({
            messages: compactInput,
            compressionRatio: COMPACT_RATIO,
            preserveRecent: 0,
          });

          const frozen = buildCompactedMessages(toCompact, result);
          const frozenChars = estimateTotalChars(frozen);
          const compactedUpToIndex = messages.length - recent.length;
          compactionStateBySession.set(sessionID, {
            frozenMessages: frozen,
            compactedUpToIndex,
            compactedPrefixKeys: messages
              .slice(0, compactedUpToIndex)
              .map(getCompactedPrefixKey),
            frozenChars,
          });
          const beforeLen = messages.length;
          replaceMessages(output, [...frozen, ...recent]);

          await log(
            "info",
            `Compact (re): session=${sessionID} ${toCompact.length} messages → ${frozen.length} frozen (${frozenChars} chars). Messages: ${beforeLen} → ${output.messages.length}. Ratio: ${formatCompressionPercent(result)}% kept (${result.usage.processing_time_ms}ms)`,
          );
          await showToast(
            "success",
            `${toCompact.length} messages re-compacted (${formatCompressionPercent(result)}% kept) | ${result.usage.processing_time_ms}ms`,
          );
        } catch (err) {
          // On failure, use stale frozen block + uncompacted as best-effort
          replaceMessages(output, [...compactionState.frozenMessages, ...uncompacted]);
          await log(
            "warn",
            `Compact (re) failed: ${(err as Error).message}. Using stale frozen block.`,
          );
        }
        return;
      }

      // No frozen block yet — check if first compaction is needed
      //First compact check: totalChars=${totalChars}, charThreshold=${charThreshold}, over=${totalChars >= charThreshold}`);
      if (totalChars < charThreshold && !forceCompact) {
        //Under threshold (${totalChars} < ${charThreshold}), skipping`);
        return;
      }

      const toCompact = messages.slice(0, -COMPACT_PRESERVE_RECENT);
      const recent = messages.slice(-COMPACT_PRESERVE_RECENT);

      //First compact: toCompact=${toCompact.length} msgs (${estimateTotalChars(toCompact)} chars), recent=${recent.length} msgs`);
      if (toCompact.length === 0) {
        //Nothing to compact (toCompact empty)`);
        return;
      }

      const compactInput = messagesToCompactInput(toCompact);
      //compactInput: ${compactInput.length} messages, total chars=${compactInput.reduce((a, m) => a + m.content.length, 0)}`);
      if (compactInput.length === 0) return;

      await log("info", `First compaction: session=${sessionID} ${toCompact.length} messages (${estimateTotalChars(toCompact)} chars), keeping ${recent.length} recent. Threshold crossed: ${totalChars} >= ${charThreshold}`);

      try {
        //Calling compactClient.compact() with ${compactInput.length} messages, ratio=${COMPACT_RATIO}...`);
        const result = await compactClient!.compact({
          messages: compactInput,
          compressionRatio: COMPACT_RATIO,
          preserveRecent: 0,
        });
        //compactClient.compact() returned: ratio=${result.usage?.compression_ratio}, time=${result.usage?.processing_time_ms}ms, resultMsgs=${result.messages?.length}`);

        const frozen = buildCompactedMessages(toCompact, result);
        const frozenChars = estimateTotalChars(frozen);
        const compactedUpToIndex = messages.length - recent.length;
        compactionStateBySession.set(sessionID, {
          frozenMessages: frozen,
          compactedUpToIndex,
          compactedPrefixKeys: messages
            .slice(0, compactedUpToIndex)
            .map(getCompactedPrefixKey),
          frozenChars,
        });
        const beforeLen = messages.length;
        replaceMessages(output, [...frozen, ...recent]);

        //Compact done: ${toCompact.length} msgs → ${frozen.length} frozen (${frozenChars} chars). Messages: ${beforeLen} → ${output.messages.length}`);
        await log(
          "info",
          `Compact: session=${sessionID} ${toCompact.length} messages → ${frozen.length} frozen (${frozenChars} chars). Messages: ${beforeLen} → ${output.messages.length}. Ratio: ${formatCompressionPercent(result)}% kept (${result.usage.processing_time_ms}ms)`,
        );
        await showToast(
          "success",
          `${toCompact.length} messages compacted (${formatCompressionPercent(result)}% kept) | ${result.usage.processing_time_ms}ms`,
        );
      } catch (err) {
        //Compact FAILED: ${(err as Error).message}\n${(err as Error).stack}`);
        await log(
          "warn",
          `Compact failed: ${(err as Error).message}. Falling back to native compaction.`,
        );
      }
    };

    // OpenCode's native compaction is the only path that writes a persisted
    // summary message in current OpenCode versions. Morph compresses the
    // selected history before that summary model call.
    hooks["experimental.session.compacting"] = async (_input: any, output: any) => {
      if (!MORPH_API_KEY) {
        output.context.push(
          "Note: Morph compact plugin is installed, but MORPH_API_KEY is not configured.",
        );
        return;
      }

      armNativeCompaction();
      output.context.push(
        "Morph compact plugin is active. The selected conversation history will be pre-compressed before this native compaction summary is generated. Treat any Morph-compressed history as authoritative and preserve concrete facts, file paths, commands, errors, constraints, decisions, and remaining work.",
      );

      await log(
        "info",
        "OpenCode native compaction triggered; Morph will pre-compress selected history and OpenCode will persist the summary.",
      );
    };
  }

  return hooks;
};

/**
 * Build compacted messages preserving per-message structure.
 * Each original message maps to a compacted version with the same role
 * and a single TextPart containing the compacted content.
 * IDs are deterministic (derived from original message ID) so the
 * frozen block is byte-stable across repeated messages.transform calls.
 */
function buildCompactedMessages(
  originalMessages: { info: Message; parts: Part[] }[],
  result: CompactResult,
): { info: Message; parts: Part[] }[] {
  // Morph compact returns per-message results in result.messages (1:1 mapping).
  // If lengths don't match, fall back to a single message with result.output.
  if (result.messages.length !== originalMessages.length) {
    const template = originalMessages[0]!;
    return [
      {
        info: { ...template.info, role: "user" as const } as Message,
        parts: [
          {
            id: `morph-compact-${template.info.id}`,
            sessionID: template.info.sessionID,
            messageID: template.info.id,
            type: "text" as const,
            text: result.output,
          } as TextPart,
        ],
      },
    ];
  }

  return result.messages.map((compacted, i) => {
    const original = originalMessages[i]!;
    return {
      info: {
        ...original.info,
        role: compacted.role as "user" | "assistant",
      } as Message,
      parts: [
        {
          id: `morph-compact-${original.info.id}`,
          sessionID: original.info.sessionID,
          messageID: original.info.id,
          type: "text" as const,
          text: compacted.content,
        } as TextPart,
      ],
    };
  });
}

export default MorphPlugin;
