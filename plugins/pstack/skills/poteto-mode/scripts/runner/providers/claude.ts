import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { adapter, isRevision, type Lane, type LaunchHostConfig, type ParseResult } from "../registry/contract.ts";
import { type AccessMode, evidence } from "../types.ts";
import {
  effortArgs,
  exactOrSuffixed,
  failedPreflight,
  finiteNumber,
  modelFromUsage,
  normalizedUsage,
  nullableString,
  object,
  type JsonObject,
} from "./shared.ts";

function deniedTools(mode: AccessMode): string {
  const always = ["Agent", "Task", "WebSearch", "WebFetch"];
  const readonly = ["Edit", "Write", "NotebookEdit"];
  return [...always, ...(mode === "read-only" ? readonly : [])].join(",");
}

function tools(mode: AccessMode): string {
  return mode === "read-only"
    ? "Read,Grep,Glob,Bash"
    : "Read,Write,Edit,Grep,Glob,Bash";
}

// Claude permission rules have no literal form for `?`: `\?` and `[?]` both fail to match it.
const CHARS_WITHOUT_LITERAL_RULE_FORM = /[?\\\u0000-\u001f\u007f]/;
const RULE_PATTERN_CHARS = /[*[\]{}]/g;

export function skillsReadRule(skillsDir: string): string | null {
  if (!skillsDir.startsWith("/") || CHARS_WITHOUT_LITERAL_RULE_FORM.test(skillsDir)) return null;
  return `Read(/${skillsDir.replace(RULE_PATTERN_CHARS, "\\$&")}/**)`;
}

const launchingSkillsReadRule = skillsReadRule(resolve(import.meta.dir, "../../../.."));

// Writers run Bash without prompts inside the OS sandbox, which confines writes to the cwd and a
// per-user temp directory. The model cannot opt a command out. When the sandbox is unavailable,
// Claude still exits 0 but every Bash call fails with an `apply-seccomp:` or `bwrap:` line, which
// only the verbose event array exposes; parse reports that as child-failed. A linked worktree's
// shared git directory is otherwise writable, so run.ts passes its literal path, which
// discoverSharedGitDir checked for glob characters.
function permissions(
  mode: AccessMode,
  sharedGitDir: string | null,
  settings: LaunchHostConfig["settings"] = {}
): string[] {
  const sandbox = mode === "read-only" ? undefined : {
    enabled: true,
    autoAllowBashIfSandboxed: true,
    allowUnsandboxedCommands: false,
    failIfUnavailable: true,
    ...(sharedGitDir === null ? {} : { filesystem: { denyWrite: [sharedGitDir] } }),
  };
  const readSkills = sandbox === undefined || launchingSkillsReadRule === null
    ? undefined
    : { allow: [launchingSkillsReadRule] };
  const args = ["--permission-mode", mode === "read-only" ? "plan" : "acceptEdits"];
  if (sandbox !== undefined || Object.keys(settings).length > 0) {
    args.push("--settings", JSON.stringify({ sandbox, permissions: readSkills, ...settings }));
  }
  return args;
}

function receiptArgv(argv: readonly string[]): readonly string[] {
  const settingsIndex = argv.indexOf("--settings", argv.indexOf("--model") + 2) + 1;
  const raw = argv[settingsIndex];
  if (settingsIndex === 0 || raw === undefined) return argv;
  const settings = object(JSON.parse(raw));
  if (settings?.apiKeyHelper === undefined) return argv;
  return argv.map((arg, index) => index === settingsIndex
    ? JSON.stringify({ ...settings, apiKeyHelper: "[redacted]" })
    : arg);
}

function loggedIn(stdout: string): boolean {
  try {
    return object(JSON.parse(stdout))?.loggedIn === true;
  } catch {
    return false;
  }
}

function matches(lane: Lane, reported: string): boolean {
  const rolling = lane.family?.rolling ?? null;
  return rolling === null ? exactOrSuffixed(lane, reported) : isRevision(rolling, reported);
}

function blocks(event: JsonObject | null, type: string): JsonObject[] {
  const content = object(event?.message)?.content;
  if (!Array.isArray(content)) return [];
  return content.map(object).filter((block): block is JsonObject => block?.type === type);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(object)
    .map((block) => block?.type === "text" && typeof block.text === "string" ? block.text : "")
    .join("\n");
}

const SANDBOX_START_FAILURE = /(?:^|\n)\s*((?:apply-seccomp|bwrap): [^\n]*)/;

function sandboxStartFailure(events: readonly unknown[]): string | null {
  const bashIds = new Set(
    events
      .map(object)
      .filter((event) => event?.type === "assistant")
      .flatMap((event) => blocks(event, "tool_use"))
      .filter((block) => block.name === "Bash")
      .map((block) => block.id)
  );
  const bashResults = events
    .map(object)
    .filter((event) => event?.type === "user")
    .flatMap((event) => blocks(event, "tool_result"))
    .filter((block) => bashIds.has(block.tool_use_id));
  const [firstLine, ...remainingLines] = bashResults.map((block) =>
    block.is_error === true ? SANDBOX_START_FAILURE.exec(resultText(block.content))?.[1] : undefined
  );
  if (firstLine === undefined || remainingLines.some((line) => line === undefined)) return null;
  return evidence(firstLine);
}

function parse(stdout: string, lane: Lane): ParseResult {
  const malformed = (message: string): ParseResult => ({ kind: "malformed", message });
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return malformed("claude did not emit valid JSON");
  }
  let value: JsonObject | null = null;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const event = object(entry);
      if (event?.type === "result") value = event;
    }
    if (value === null) return malformed("claude result did not contain a terminal event");
  } else {
    value = object(raw);
    if (value === null) return malformed("claude emitted a non-object result");
  }

  if (value.is_error === true) return malformed("claude reported an error result");
  const text = nullableString(value.result);
  if (text === null) return malformed("claude result did not contain final text");

  const metadata = {
    reportedModel: modelFromUsage(value.modelUsage, lane, matches),
    sessionId: nullableString(value.session_id ?? value.sessionId),
    usage: normalizedUsage(value.usage),
    costUsd: finiteNumber(value.total_cost_usd) ?? null,
  };
  const sandboxFailure = Array.isArray(raw) ? sandboxStartFailure(raw) : null;
  if (sandboxFailure !== null) {
    return {
      kind: "provider-failure",
      status: "child-failed",
      message: `claude could not start its Bash sandbox: ${sandboxFailure}`,
      metadata,
    };
  }
  return { kind: "complete", text, metadata };
}

const CONNECTION_KEYS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"] as const;
const AUTH_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

function configHome(source: NodeJS.ProcessEnv): string | null {
  if (source.CLAUDE_CONFIG_DIR) return source.CLAUDE_CONFIG_DIR;
  return source.HOME ? join(source.HOME, ".claude") : null;
}

function readClaudeSettings(source: NodeJS.ProcessEnv): JsonObject | null {
  const home = configHome(source);
  if (home === null) return null;
  const path = join(home, "settings.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT") return null;
    throw new Error(`could not read Claude settings ${path}: ${code}`);
  }
  try {
    return object(JSON.parse(text));
  } catch {
    throw new Error(`Claude settings ${path} are not valid JSON`);
  }
}

function connectionDefaults(env: JsonObject | null): Record<string, string> {
  return Object.fromEntries(
    CONNECTION_KEYS.flatMap((key) => {
      const value = nullableString(env?.[key]);
      return value === null ? [] : [[key, value]];
    })
  );
}

// `--setting-sources project` excludes the user settings, including gateway configuration.
function hostConfig(source: NodeJS.ProcessEnv): LaunchHostConfig {
  const hasSourceAuth = AUTH_KEYS.some((key) => source[key] !== undefined);
  const useSettings = !hasSourceAuth && !CONNECTION_KEYS.some((key) => source[key] !== undefined);
  const config = useSettings ? readClaudeSettings(source) : null;
  const env = object(config?.env);
  const hasSettingsAuth = AUTH_KEYS.some((key) => nullableString(env?.[key]) !== null);
  const apiKeyHelper = hasSettingsAuth ? null : nullableString(config?.apiKeyHelper);
  return {
    environmentDefaults: connectionDefaults(env),
    settings: apiKeyHelper === null ? {} : { apiKeyHelper },
  };
}

export const claude = adapter({
  id: "claude",
  executable: "claude",
  effortIn: "flag",
  preflight: {
    argv: () => ["auth", "status", "--json"],
    retryAfterUnauthenticatedMs: null,
    classify: (run) => run.exitCode === 0 && loggedIn(run.stdout)
      ? { kind: "passed", evidence: "authenticated" }
      : failedPreflight(run, "unauthenticated"),
  },
  launch: {
    prompt: "stdin",
    sidecar: null,
    supports: ["read-only", "isolated-write"],
    needsSharedGitDir: (access) => access.mode === "isolated-write",
    argv: (lane, facts) => [
      "-p",
      "--model",
      lane.model,
      ...effortArgs(lane, ["--effort", lane.effort]),
      ...permissions(lane.access.mode, facts.sharedGitDir, facts.hostConfig?.settings),
      "--setting-sources",
      "project",
      "--strict-mcp-config",
      "--tools",
      tools(lane.access.mode),
      "--no-session-persistence",
      "--disable-slash-commands",
      "--disallowed-tools",
      deniedTools(lane.access.mode),
      "--output-format",
      "json",
      "--verbose",
    ],
    receiptArgv,
  },
  parse: (run, lane) => parse(run.stdout, lane),
  proof: { report: "required", matches },
  environment: (access) => ({
    kind: "inherit",
    dropPrefixes: access.mode === "isolated-write" ? ["GIT_"] : [],
  }),
  hostConfig,
  docs: {
    name: "Claude Code CLI",
    hostPrerequisites: [],
    statePaths: ["the Claude config home (`CLAUDE_CONFIG_DIR`, else `~/.claude`)"],
    notes: [
      "`--verbose` makes Claude emit its event array, so the runner reports `child-failed` when every Bash call fails to start its sandbox (`apply-seccomp:` or `bwrap:`).",
      "The runner passes `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` from the `env` of `settings.json` in the Claude config home only when the shell sets none of `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, or `ANTHROPIC_API_KEY`.",
      "When the runner uses those settings, it also forwards `apiKeyHelper` if the settings `env` supplies neither `ANTHROPIC_API_KEY` nor `ANTHROPIC_AUTH_TOKEN`.",
    ],
  },
});
