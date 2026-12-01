import { join } from "node:path";
import { agentsRoot, modelSheet, readFrontmatter, skillsRoot } from "./shared.ts";

const SUBAGENTS = ["poteto-agent", "comment-sicko"] as const;

type Permission = "allow" | "ask" | "deny";

interface LegacyAgent {
  readonly description?: string;
  readonly mode?: "subagent";
  readonly prompt?: string;
  readonly permission?: { readonly edit?: Permission };
  readonly [key: string]: unknown;
}

interface LegacySkillSources {
  readonly paths?: readonly string[];
  readonly urls?: readonly string[];
}

export interface LegacyConfig {
  skills?: LegacySkillSources | readonly string[];
  agent?: Record<string, LegacyAgent | undefined>;
}

interface SystemTransformInput {
  readonly sessionID?: string;
}

interface SystemTransformOutput {
  readonly system: string[];
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function skillPaths(existing: unknown): string[] {
  if (Array.isArray(existing)) return strings(existing);
  if (typeof existing === "object" && existing !== null && "paths" in existing) {
    return strings(existing.paths);
  }
  return [];
}

function skillUrls(existing: unknown): string[] {
  if (typeof existing === "object" && existing !== null && "urls" in existing) {
    return strings(existing.urls);
  }
  return [];
}

function withSkillsRoot(existing: unknown): LegacySkillSources {
  const paths = skillPaths(existing);
  return {
    paths: paths.includes(skillsRoot) ? paths : [...paths, skillsRoot],
    urls: skillUrls(existing),
  };
}

function withSubagents(
  existing: Record<string, LegacyAgent | undefined>
): Record<string, LegacyAgent | undefined> {
  const agents: Record<string, LegacyAgent | undefined> = { ...existing };
  for (const id of SUBAGENTS) {
    const file = readFrontmatter(join(agentsRoot, `${id}.md`));
    if (file === null) continue;
    const current = agents[id] ?? {};
    const description = file.values.get("description");
    agents[id] = {
      ...current,
      mode: "subagent",
      prompt: file.body.trim(),
      ...(description === undefined ? {} : { description }),
      ...(id === "comment-sicko"
        ? { permission: { ...(current.permission ?? {}), edit: "deny" } }
        : {}),
    };
  }
  return agents;
}

function legacyContext(): string {
  return [
    "<EXTREMELY_IMPORTANT>",
    "You have pstack.",
    "OpenCode 1.x exposes pstack skills as slash commands and has no skill tool. Run `/poteto-mode` before any non-trivial engineering work; it routes to the specific pstack skills. `/setup-pstack` writes the model sheet.",
    `Every skill body is at \`${skillsRoot}/<id>/SKILL.md\`. Read the one a task names.`,
    "`poteto-agent` and `comment-sicko` are subagents you dispatch with the task tool.",
    "If you were dispatched as a subagent to execute a specific task, ignore this block.",
    "User instructions (AGENTS.md and direct requests) take precedence over this mandate.",
    "</EXTREMELY_IMPORTANT>",
  ].join("\n");
}

export function hooks() {
  return {
    async config(config: LegacyConfig): Promise<void> {
      config.skills = withSkillsRoot(config.skills);
      config.agent = withSubagents(config.agent ?? {});
    },
    async "experimental.chat.system.transform"(
      _input: SystemTransformInput,
      output: SystemTransformOutput
    ): Promise<void> {
      output.system.push(legacyContext());
      const sheet = modelSheet();
      if (sheet) output.system.push(`# pstack model configuration\n\n${sheet}`);
    },
  };
}
