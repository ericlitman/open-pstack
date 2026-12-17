import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AccessKind, PARENTS, type Parent } from "../types.ts";
import { access, type EnvPolicy, type ProviderAdapter } from "./contract.ts";
import { defaultDescriptor, effortsOf, modelIds, REGISTRY, type Registry } from "./index.ts";

export interface GeneratedFile {
  readonly path: string;
  readonly content: string;
}

export const CATALOG_PATH = "skills/poteto-mode/references/model-catalog.md";
export const WRITE_COMMAND = "bun runner/registry/render.ts --write";
const WRITE_HINT = `Run \`${WRITE_COMMAND}\` from plugins/pstack/skills/poteto-mode/scripts.`;
const PLUGIN_ROOT = join(import.meta.dir, "../../../../..");
const AGENT = /^pstack-.*\.md$/;
export const SHARED_AGENTS_DIR = "agents";
export const CLAUDE_AGENTS_DIR = "claude-agents";
export const GROK_AGENTS_DIR = "grok-agents";
export const CLAUDE_MANIFEST_PATH = ".claude-plugin/plugin.json";
const SHARED_AGENTS = ["poteto-agent", "comment-sicko"] as const;

const SHEET_HEADER = [
  "# pstack model configuration",
  "# defaults: 3",
  "",
  "Provider-qualified per-role choices. Read the installed pstack provider-dispatch reference before dispatching a configured role. Every documented role remains present. `inherit-parent` and `auto` use the parent model natively and still count as one panel lane.",
];

const code = (value: string): string => `\`${value}\``;
const row = (cells: readonly string[]): string => `| ${cells.join(" | ")} |`;
const table = (header: readonly string[], rows: readonly (readonly string[])[]): string[] => [
  row(header),
  row(header.map(() => "---")),
  ...rows.map(row),
];

function route(adapter: ProviderAdapter, parent: Parent): string {
  if (adapter.id !== parent) return "external runner";
  const native = `native ${code(PARENTS[parent].native)}`;
  return PARENTS[parent].explicitLaneRoute === "native"
    ? native
    : `explicit descriptor: external runner; ${code("inherit-parent")}, ${code("auto")}: ${native}`;
}

function policy(value: EnvPolicy, long: boolean): string {
  if (value.kind === "inherit") {
    return value.dropPrefixes.length === 0
      ? "inherited"
      : `inherited without ${value.dropPrefixes.map((prefix) => code(`${prefix}*`)).join(", ")}`;
  }
  if (!long) return "allowlist";
  const set = Object.entries(value.set ?? {}).map(([name, setting]) => code(`${name}=${setting}`));
  return `only ${value.names.map(code).join(" ")}, and variables starting with ${value.prefixes.map(code).join(", ")}`
    + (set.length === 0 ? "" : `; sets ${set.join(", ")}`);
}

function accessOf(kind: AccessKind) {
  return kind === "isolated-write-full-access" ? access("isolated-write", "full-access") : access(kind);
}

function environment(adapter: ProviderAdapter, long: boolean): string {
  const sidecarDir = adapter.launch.sidecar === null ? null : "<receipt>.provider";
  const policies = adapter.launch.supports.map((kind) => [kind, policy(adapter.environment(accessOf(kind), sidecarDir), long)] as const);
  return new Set(policies.map(([, rendered]) => rendered)).size === 1
    ? policies[0]![1]
    : policies.map(([kind, rendered]) => `${kind}: ${rendered}`).join("; ");
}

const list = (items: readonly string[]): string => items.length === 0 ? "none" : items.join("; ");

export function renderCatalog(registry: Registry): GeneratedFile {
  const named = new Set<string>(registry.roleDefaults.flatMap((entry) => entry.lanes));
  const parents = Object.keys(PARENTS) as Parent[];
  const lines = [
    `<!-- Generated from registry/models.ts and registry/providers.ts; do not edit. ${WRITE_HINT} -->`,
    "",
    "# Model catalog",
    "",
    "Model and provider facts for [`provider-dispatch.md`](provider-dispatch.md), which holds the dispatch rules.",
    "",
    "## Model matrix",
    "",
    ...table(
      ["Family", "Label", "Provider", "Model", "Default effort", "Selectable efforts", "Claude-native agents", "Status", "Upstream pstack choice"],
      registry.families.map((family) => [
        family.name,
        family.label,
        family.provider,
        family.model,
        family.defaultEffort,
        effortsOf(family).join(" "),
        family.provider === "claude" ? code(`pstack-${family.name}-<effort>`) : "-",
        named.has(family.name) ? "default" : "optional",
        family.upstream ?? "-",
      ])
    ),
    "",
    "A family is `default` when a role default names it and `optional` otherwise. A Claude-native agent exists for each selectable effort of a Claude family.",
    "",
    "Effort in the model ID: for these families the effort selects the CLI model, and argv carries no effort flag.",
    "",
    ...table(
      ["Family", "Effort", "CLI model"],
      registry.families.flatMap((family) => effortsOf(family).flatMap((effort) => {
        const id = modelIds(family)?.[effort];
        return id === undefined ? [] : [[family.name, effort, code(id)]];
      }))
    ),
    "",
    "## Kept predecessors and normalization",
    "",
    ...table(
      ["Provider", "Kept model", "Family", "Current model", "Selectable efforts"],
      registry.families.flatMap((family) => (family.predecessors ?? []).map((kept) => [
        family.provider,
        kept.model,
        family.name,
        family.model,
        kept.efforts.join(" "),
      ]))
    ),
    "",
    "Rolling aliases:",
    "",
    ...table(
      ["Family", "Alias", "Versioned predecessor"],
      registry.families.flatMap((family) => family.rolling === undefined ? [] : [[
        family.name,
        code(family.model),
        `${code(`${family.rolling.revisionPrefix}<revision>`)}, where the revision contains only digits and hyphens`,
      ]])
    ),
    "",
    "## Routes",
    "",
    ...table(
      ["Provider", ...parents.map((parent) => `${PARENTS[parent].harness} parent`), "Access modes", "Prompt", "Model proof", "Child environment", "Host prerequisites"],
      registry.adapters.map((adapter) => [
        adapter.id,
        ...parents.map((parent) => route(adapter, parent)),
        adapter.launch.supports.map(code).join(", "),
        adapter.launch.prompt,
        adapter.proof.report === "required" ? "provider report" : "pinned argv",
        environment(adapter, false),
        adapter.docs.hostPrerequisites.length === 0 ? "-" : adapter.docs.hostPrerequisites.join("; "),
      ])
    ),
    "",
    "The runner refuses an access mode outside a provider's Access modes cell before launch. `isolated-write-full-access` is a writer capability, not a `--mode` value: the runner takes it as `--mode isolated-write --writer-sandbox full-access`, which a parent passes only when the model sheet opts in, as [`provider-dispatch.md`](provider-dispatch.md#writer-sandbox) says. A provider whose cell lists `isolated-write-full-access` without `isolated-write` has no confined writer and writes only with that opt-in.",
    "",
    "## Provider notes",
    ...registry.adapters.flatMap((adapter) => [
      "",
      `### ${adapter.id}: ${adapter.docs.name}`,
      "",
      `- Executable: ${code(adapter.executable)}.`,
      `- Host prerequisites: ${list(adapter.docs.hostPrerequisites)}.`,
      `- State paths: ${list(adapter.docs.statePaths)}.`,
      `- Child environment: ${environment(adapter, true)}.`,
      ...adapter.docs.notes.map((note) => `- ${note}`),
    ]),
    "",
    "## Role defaults",
    "",
    "The complete first-run sheet. A sheet that lacks a role uses that role's line here.",
    "",
    "```markdown",
    ...SHEET_HEADER,
    "",
    ...registry.roleDefaults.map(({ role, lanes }) => `${role}: ${lanes.map((name) => {
      const family = registry.families.find((entry) => entry.name === name);
      return family === undefined ? name : defaultDescriptor(family);
    }).join(", ")}`),
    "```",
    "",
  ];
  return { path: CATALOG_PATH, content: lines.join("\n") };
}

function nativeAgentNames(registry: Registry): readonly { readonly name: string; readonly family: Registry["families"][number]; readonly effort: string }[] {
  return registry.families.filter((family) => family.provider === "claude").flatMap((family) =>
    effortsOf(family).map((effort) => ({ name: `pstack-${family.name}-${effort}`, family, effort }))
  );
}

const nativeAgentPath = (name: string): string => `${CLAUDE_AGENTS_DIR}/${name}.md`;

export function claudeManifestAgents(registry: Registry): readonly string[] {
  return [
    ...SHARED_AGENTS.map((name) => `${SHARED_AGENTS_DIR}/${name}.md`),
    ...nativeAgentNames(registry).map(({ name }) => nativeAgentPath(name)),
  ].map((path) => `./${path}`);
}

export function renderNativeAgents(registry: Registry): readonly GeneratedFile[] {
  return nativeAgentNames(registry).map(({ name, family, effort }) => ({
    path: nativeAgentPath(name),
    content: [
      "---",
      `name: ${name}`,
      `description: Native Claude lane for pstack roles configured as ${family.provider}:${family.model}@${effort}.`,
      `model: ${family.model}`,
      `effort: ${effort}`,
      "disallowedTools: Agent, Task",
      "---",
      "",
      `# pstack ${family.label} lane`,
      "",
      "Execute only the task and path scope the parent assigns. Read the grounding artifacts by path. Do not choose another model, spawn another agent, or start a pstack workflow. If the assignment is read-only, do not modify files. Return the requested artifact or verdict plus a concise rationale.",
      "",
    ].join("\n"),
  }));
}

export function renderClaudeManifest(registry: Registry, pluginRoot: string): GeneratedFile {
  const source = read(join(pluginRoot, CLAUDE_MANIFEST_PATH));
  if (source === null) throw new Error(`missing source manifest ${CLAUDE_MANIFEST_PATH}`);
  let manifest: unknown;
  try {
    manifest = JSON.parse(source);
  } catch (error) {
    throw new Error(`malformed source manifest ${CLAUDE_MANIFEST_PATH}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`malformed source manifest ${CLAUDE_MANIFEST_PATH}: not a JSON object`);
  }
  const projected = { ...manifest, agents: claudeManifestAgents(registry) };
  return { path: CLAUDE_MANIFEST_PATH, content: `${JSON.stringify(projected, null, 2)}\n` };
}

export function renderGrokAgents(pluginRoot: string): readonly GeneratedFile[] {
  return SHARED_AGENTS.flatMap((name) => {
    const content = read(join(pluginRoot, `${SHARED_AGENTS_DIR}/${name}.md`));
    return content === null ? [] : [{ path: `${GROK_AGENTS_DIR}/${name}.md`, content }];
  });
}

function generated(registry: Registry, pluginRoot: string): readonly GeneratedFile[] {
  return [
    renderCatalog(registry),
    ...renderNativeAgents(registry),
    renderClaudeManifest(registry, pluginRoot),
    ...renderGrokAgents(pluginRoot),
  ];
}

function read(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function listed(pluginRoot: string, dir: string, pattern: RegExp): string[] {
  const path = join(pluginRoot, dir);
  return (existsSync(path) ? readdirSync(path) : []).filter((name) => pattern.test(name)).map((name) => `${dir}/${name}`);
}

function strays(registry: Registry, pluginRoot: string): string[] {
  const expected = new Set(
    [...renderNativeAgents(registry), ...renderGrokAgents(pluginRoot)].map((file) => file.path)
  );
  return [
    ...listed(pluginRoot, SHARED_AGENTS_DIR, AGENT),
    ...listed(pluginRoot, CLAUDE_AGENTS_DIR, AGENT),
    ...listed(pluginRoot, GROK_AGENTS_DIR, /\.md$/),
  ]
    .filter((path) => !expected.has(path))
    .sort();
}

export function driftReport(registry: Registry, pluginRoot: string): readonly string[] {
  const report = generated(registry, pluginRoot).flatMap((file) => {
    const actual = read(join(pluginRoot, file.path));
    if (actual === null) return [`missing ${file.path}`];
    return actual === file.content ? [] : [`stale ${file.path}`];
  });
  return [...report, ...strays(registry, pluginRoot).map((path) => `stray ${path}`)];
}

export function driftMessage(report: readonly string[]): string {
  return report.length === 0 ? "" : [...report, WRITE_HINT].join("\n");
}

export function writeGenerated(registry: Registry, pluginRoot: string): void {
  for (const file of generated(registry, pluginRoot)) {
    const path = join(pluginRoot, file.path);
    if (read(path) === file.content) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content);
  }
  for (const path of strays(registry, pluginRoot)) rmSync(join(pluginRoot, path));
}

function command(argv: readonly string[], pluginRoot: string): number {
  if (argv.length === 1 && argv[0] === "--write") {
    writeGenerated(REGISTRY, pluginRoot);
    return 0;
  }
  if (argv.length === 1 && argv[0] === "--check") {
    const message = driftMessage(driftReport(REGISTRY, pluginRoot));
    if (message === "") return 0;
    process.stderr.write(`${message}\n`);
    return 1;
  }
  process.stderr.write("Usage: bun runner/registry/render.ts --write | --check\n");
  return 64;
}

export function main(argv: readonly string[], pluginRoot = PLUGIN_ROOT): number {
  try {
    return command(argv, pluginRoot);
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (import.meta.main) process.exit(main(Bun.argv.slice(2)));
