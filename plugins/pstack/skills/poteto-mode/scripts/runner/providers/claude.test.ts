import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { access } from "../registry/contract.ts";
import type { LaneRequest } from "../registry/index.ts";
import { adapterSuite, testLane } from "./adapter-suite.ts";
import * as claudeProvider from "./claude.ts";
import { claude } from "./claude.ts";
import { grok } from "./grok.ts";

adapterSuite(claude);

const lane = (request: Partial<LaneRequest> = {}) =>
  testLane({ provider: "claude", model: "fable", ...request });
const argv = (
  request: Partial<LaneRequest> = {},
  sharedGitDir: string | null = null,
  sourceEnv?: NodeJS.ProcessEnv
) => claude.launch.argv(lane(request), {
  sharedGitDir,
  providerSidecar: null,
  hostConfig: sourceEnv === undefined ? undefined : claude.hostConfig?.(sourceEnv),
});
const launchSettings = (args: readonly string[]): unknown =>
  JSON.parse(args[args.indexOf("--settings") + 1] ?? "");
const skillsDir = resolve(import.meta.dir, "../../../..");
const skillsRead = { allow: [`Read(/${skillsDir}/**)`] };
const parse = (stdout: string, request: Partial<LaneRequest> = {}) =>
  claude.parse({ exitCode: 0, stdout, stderr: "", sidecar: null }, lane(request));

const seccomp = "apply-seccomp: failed to apply seccomp filter: Operation not permitted";
const toolUse = (id: string, name = "Bash") =>
  ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input: {} }] } });
const toolResult = (id: string, content: unknown, isError = true) =>
  ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }] } });
const terminal = {
  type: "result", is_error: false, result: "I could not run commands.",
  session_id: "s1", modelUsage: { "claude-fable-9-9": {} },
};

describe("claude launch", () => {
  it("passes Claude model, effort, permissions, and no-recursion controls", () => {
    expect(claude.executable).toBe("claude");
    expect(claude.launch.prompt).toBe("stdin");
    const args = argv();
    expect(args).toEqual([
      "-p",
      "--model",
      "fable",
      "--effort",
      "max",
      "--permission-mode",
      "plan",
      "--setting-sources",
      "project",
      "--strict-mcp-config",
      "--tools",
      "Read,Grep,Glob,Bash",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--disallowed-tools",
      "Agent,Task,WebSearch,WebFetch,Edit,Write,NotebookEdit",
      "--output-format",
      "json",
      "--verbose",
    ]);
    expect(args).not.toContain("bypassPermissions");
  });

  it("uses a bounded write mode without blanket bypasses", () => {
    expect(argv({ mode: "isolated-write" })).toEqual(
      expect.arrayContaining([
        "--permission-mode",
        "acceptEdits",
        "--tools",
        "Read,Write,Edit,Grep,Glob,Bash",
      ])
    );
  });

  it("sandboxes Claude writers and denies a shared git directory when one is supplied", () => {
    const writer = { mode: "isolated-write" };
    const sandbox = {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      failIfUnavailable: true,
    };
    expect(launchSettings(argv(writer))).toEqual({ sandbox, permissions: skillsRead });
    expect(launchSettings(argv(writer, "/repo/.git"))).toEqual({
      sandbox: { ...sandbox, filesystem: { denyWrite: ["/repo/.git"] } },
      permissions: skillsRead,
    });
    expect(launchSettings(argv(writer, "/srv/my repo/.git"))).toEqual({
      sandbox: { ...sandbox, filesystem: { denyWrite: ["/srv/my repo/.git"] } },
      permissions: skillsRead,
    });

    const reader = argv({}, "/repo/.git");
    expect(reader).toEqual(expect.arrayContaining(["--permission-mode", "plan"]));
    expect(reader).not.toContain("--settings");
  });

  it("lets a Claude writer read the skills directory it launched from", () => {
    expect(existsSync(join(skillsDir, "poteto-mode", "worker.md"))).toBe(true);
    expect(skillsDir.startsWith("/")).toBe(true);
    expect(launchSettings(argv({ mode: "isolated-write" }))).toMatchObject({ permissions: skillsRead });
    expect(argv()).not.toContain("--settings");
  });

  it("escapes rule pattern characters in the skills directory", () => {
    expect(claudeProvider.skillsReadRule("/example/pstack/skills")).toBe("Read(//example/pstack/skills/**)");
    expect(claudeProvider.skillsReadRule("/example/a*b[c]{d} (e)/skills")).toBe(
      "Read(//example/a\\*b\\[c\\]\\{d\\} (e)/skills/**)"
    );
  });

  for (const [name, dir] of [
    ["a question mark", "/example/why?/skills"],
    ["a backslash", "/example/back\\slash/skills"],
    ["a control character", "/example/new\nline/skills"],
    ["a relative path", "example/skills"],
    ["a Windows path", "C:\\example\\skills"],
  ] as const) {
    it(`adds no skills read rule for ${name}`, () => {
      expect(claudeProvider.skillsReadRule(dir)).toBeNull();
    });
  }

  it("asks run.ts for the shared git directory only for a writer", () => {
    expect(claude.launch.needsSharedGitDir(access("isolated-write"))).toBe(true);
    expect(claude.launch.needsSharedGitDir(access("read-only"))).toBe(false);
  });

  it("covers low, medium, and high", () => {
    for (const effort of ["low", "medium", "high"] as const) {
      expect(argv({ effort })).toEqual(expect.arrayContaining(["--effort", effort]));
    }
  });
});

describe("claude launch authentication", () => {
  const apiKeyHelper = "/example/claude-auth";
  let configDir: string;
  let sourceEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "pstack-claude-settings-"));
    sourceEnv = { CLAUDE_CONFIG_DIR: configDir };
  });
  afterEach(() => rmSync(configDir, { recursive: true }));

  function writeSettings(settings: object): void {
    writeFileSync(join(configDir, "settings.json"), JSON.stringify(settings));
  }

  it("passes the settings gateway and helper when the source has no connection or auth values", () => {
    const env = { ANTHROPIC_BASE_URL: "https://gateway.example" };
    writeSettings({ apiKeyHelper, env });
    expect(claude.hostConfig?.(sourceEnv)?.environmentDefaults).toEqual(env);
    expect(launchSettings(argv({}, null, sourceEnv))).toEqual({ apiKeyHelper });
  });

  it("leaves the settings gateway, token, and helper out when the source has an API key", () => {
    writeSettings({
      apiKeyHelper,
      env: { ANTHROPIC_BASE_URL: "https://gateway.example", ANTHROPIC_AUTH_TOKEN: "settings-token" },
    });
    const source = { ...sourceEnv, ANTHROPIC_API_KEY: "source-key" };
    expect(claude.hostConfig?.(source)).toEqual({ environmentDefaults: {}, settings: {} });
    expect(argv({}, null, source)).not.toContain("--settings");
  });

  it("merges helper and sandbox into one inline settings object for a writer", () => {
    writeSettings({ apiKeyHelper });
    const writer = { mode: "isolated-write" };
    const args = argv(writer, "/repo/.git", sourceEnv);
    expect(args.filter((arg) => arg === "--settings")).toHaveLength(1);
    expect(launchSettings(args)).toEqual({
      apiKeyHelper,
      sandbox: {
        enabled: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        failIfUnavailable: true,
        filesystem: { denyWrite: ["/repo/.git"] },
      },
      permissions: skillsRead,
    });
  });

  for (const key of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
    it(`omits the helper when ${key} is set in the source or settings env`, () => {
      writeSettings({ apiKeyHelper });
      expect(argv({}, null, { ...sourceEnv, [key]: "source-auth" })).toEqual(argv());
      writeSettings({ apiKeyHelper, env: { [key]: "settings-auth" } });
      expect(argv({}, null, sourceEnv)).toEqual(argv());
    });
  }

  it("keeps the existing argv without a settings file or a non-empty string helper", () => {
    const writer = { mode: "isolated-write" };
    expect(argv({}, null, sourceEnv)).toEqual(argv());
    for (const apiKeyHelper of [undefined, "", 42]) {
      writeSettings({ apiKeyHelper });
      expect(argv({}, null, sourceEnv)).toEqual(argv());
      expect(argv(writer, null, sourceEnv)).toEqual(argv(writer));
    }
  });
});

describe("claude parse", () => {
  it("extracts Claude text, model, usage, cost, and session", () => {
    expect(parse(JSON.stringify({
      result: "CLAUDE_OK",
      session_id: "claude-session",
      usage: { input_tokens: 10, output_tokens: 3 },
      total_cost_usd: 0.05,
      modelUsage: { "claude-fable-9-9": { inputTokens: 10 } },
    }))).toMatchObject({
      kind: "complete",
      text: "CLAUDE_OK",
      metadata: {
        reportedModel: "claude-fable-9-9",
        sessionId: "claude-session",
        usage: { inputTokens: 10, outputTokens: 3 },
        costUsd: 0.05,
      },
    });
  });

  it("extracts the last Claude result event and its terminal metadata", () => {
    expect(parse(JSON.stringify([
      { type: "system", model: "claude-opus-9" },
      { type: "result", result: "EARLIER_RESULT" },
      null,
      { type: "assistant", message: { content: [{ type: "text", text: "progress" }] } },
      {
        type: "result", is_error: false, result: "CLAUDE_ARRAY_OK",
        session_id: "claude-array-session",
        usage: { input_tokens: 14, output_tokens: 4, cache_read_input_tokens: 2 },
        total_cost_usd: 0.03,
        modelUsage: { "claude-haiku-4-5-20251001": {}, "claude-fable-9-9": {} },
      },
      { type: "system", result: "NOT_A_TERMINAL_RESULT" },
    ]))).toMatchObject({
      kind: "complete",
      text: "CLAUDE_ARRAY_OK",
      metadata: {
        reportedModel: "claude-fable-9-9",
        sessionId: "claude-array-session",
        usage: { inputTokens: 14, outputTokens: 4, cachedInputTokens: 2 },
        costUsd: 0.03,
      },
    });
  });

  it("rejects Claude terminal errors before accepting partial or missing text", () => {
    for (const result of ["partial text", undefined]) {
      const terminal = { type: "result", is_error: true, result };
      for (const raw of [terminal, [{ type: "result", result: "earlier success" }, terminal]]) {
        expect(parse(JSON.stringify(raw)))
          .toEqual({ kind: "malformed", message: "claude reported an error result" });
      }
    }
  });

  it("rejects Claude arrays without a terminal result event", () => {
    for (const raw of [[], [null, "text"], [{ type: "assistant", result: "progress" }]]) {
      expect(parse(JSON.stringify(raw)))
        .toEqual({ kind: "malformed", message: "claude result did not contain a terminal event" });
    }
  });

  it("rejects Claude terminal results without final text", () => {
    for (const result of [undefined, "", 42]) {
      const terminal = { type: "result", is_error: false, result };
      for (const raw of [terminal, [terminal]]) {
        expect(parse(JSON.stringify(raw)))
          .toEqual({ kind: "malformed", message: "claude result did not contain final text" });
      }
    }
  });

  it("rejects malformed responses", () => {
    expect(parse("not-json")).toEqual({ kind: "malformed", message: "claude did not emit valid JSON" });
  });

  it("selects the requested Claude model when usage includes a side model", () => {
    expect(parse(JSON.stringify({
      result: "CLAUDE_OK",
      modelUsage: {
        "claude-haiku-4-5-20251001": {},
        "claude-fable-9-9": {},
      },
    }))).toMatchObject({ metadata: { reportedModel: "claude-fable-9-9" } });
  });
});

describe("claude Bash sandbox startup failure", () => {
  const sandboxFailed = (line: string) => ({
    kind: "provider-failure",
    status: "child-failed",
    message: `claude could not start its Bash sandbox: ${line}`,
    metadata: { reportedModel: "claude-fable-9-9", sessionId: "s1" },
  });
  const bwrap = "bwrap: No permissions to create new namespace";

  for (const { name, events, mode, expected } of [
    {
      name: "apply-seccomp string content",
      events: [toolUse("b1"), toolResult("b1", `Exit code 1\n${seccomp}`)],
      expected: sandboxFailed(seccomp),
    },
    {
      name: "bwrap text-block content",
      events: [toolUse("b1"), toolResult("b1", [{ type: "text", text: `  ${bwrap}\nmore` }])],
      expected: sandboxFailed(bwrap),
    },
    {
      name: "read-only lane",
      events: [toolUse("b1"), toolResult("b1", seccomp)],
      mode: "read-only" as const,
      expected: sandboxFailed(seccomp),
    },
    {
      name: "mixed success and failure",
      events: [toolUse("b1"), toolResult("b1", seccomp), toolUse("b2"), toolResult("b2", "ok", false)],
      expected: { kind: "complete" },
    },
    {
      name: "mixed sandbox startup failure and ordinary Bash error",
      events: [
        toolUse("b1"), toolResult("b1", seccomp),
        toolUse("b2"), toolResult("b2", "Exit code 1\nno matches"),
      ],
      expected: { kind: "complete", text: terminal.result },
    },
    {
      name: "two sandbox startup failures",
      events: [toolUse("b1"), toolResult("b1", seccomp), toolUse("b2"), toolResult("b2", bwrap)],
      expected: sandboxFailed(seccomp),
    },
    {
      name: "ordinary Bash error",
      events: [toolUse("b1"), toolResult("b1", "Exit code 2\nls: missing: No such file or directory")],
      expected: { kind: "complete" },
    },
    { name: "no tool calls", events: [], expected: { kind: "complete" } },
    {
      name: "non-Bash tool error",
      events: [toolUse("r1", "Read"), toolResult("r1", bwrap)],
      expected: { kind: "complete" },
    },
  ]) {
    it(`classifies ${name}`, () => {
      expect(parse(JSON.stringify([...events, terminal]), { mode: mode ?? "isolated-write" }))
        .toMatchObject(expected);
    });
  }
});

describe("claude model proof", () => {
  it("matches only concrete Claude revisions from the requested rolling family", () => {
    const fable = lane();
    expect(claude.proof.matches(fable, "claude-fable-9-9")).toBe(true);
    expect(claude.proof.matches(lane({ model: "opus" }), "claude-opus-9")).toBe(true);
    expect(claude.proof.matches(fable, "claude-opus-9")).toBe(false);
    expect(claude.proof.matches(fable, "claude-fable-beta")).toBe(false);
    expect(claude.proof.matches(fable, "fable")).toBe(false);
    expect(claude.proof.matches(fable, "fable-preview")).toBe(false);
    expect(grok.proof.matches(testLane({ provider: "grok", model: "fable" }), "claude-fable-9-9")).toBe(false);
  });

  it("matches an unregistered Claude model exactly or with a suffix", () => {
    const pinned = lane({ model: "claude-sonnet-x" });
    expect(claude.proof.matches(pinned, "claude-sonnet-x")).toBe(true);
    expect(claude.proof.matches(pinned, "claude-sonnet-x-20260101")).toBe(true);
    expect(claude.proof.matches(pinned, "claude-sonnet-y")).toBe(false);
  });

  it("holds the registered Opus 5.5 pin to its own model and Sonnet to its own revisions", () => {
    const pin = lane({ model: "claude-opus-5-5" });
    expect(pin.family?.name).toBe("opus-5-5");
    expect(claude.proof.matches(pin, "claude-opus-5-5")).toBe(true);
    expect(claude.proof.matches(pin, "claude-opus-5-6")).toBe(false);
    expect(claude.proof.matches(pin, "claude-opus-5")).toBe(false);
    const sonnet = lane({ model: "sonnet" });
    expect(claude.proof.matches(sonnet, "claude-sonnet-5-5")).toBe(true);
    expect(claude.proof.matches(sonnet, "claude-opus-5-5")).toBe(false);
  });
});

describe("claude preflight", () => {
  it("passes only a logged-in JSON status with exit 0", () => {
    const classify = (exitCode: number, stdout: string) =>
      claude.preflight.classify({ exitCode, stdout, stderr: "" }, lane());
    expect(classify(0, JSON.stringify({ loggedIn: true }))).toEqual({ kind: "passed", evidence: "authenticated" });
    expect(classify(1, JSON.stringify({ loggedIn: true }))).toEqual({ kind: "unauthenticated" });
    expect(classify(0, JSON.stringify({ loggedIn: false }))).toEqual({ kind: "unauthenticated" });
    expect(classify(0, "[]")).toEqual({ kind: "unauthenticated" });
    expect(classify(0, "model claude-x is not supported")).toEqual({ kind: "unavailable-model" });
    expect(claude.preflight.argv(lane(), null)).toEqual(["auth", "status", "--json"]);
    expect(claude.preflight.retryAfterUnauthenticatedMs).toBeNull();
  });
});
