import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Plugin, Skill } from "@opencode/plugin";

const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
const skillsRoot = join(pluginRoot, "skills");
const agentsRoot = join(pluginRoot, "agents");

interface Frontmatter {
  readonly values: ReadonlyMap<string, string>;
  readonly body: string;
}

function frontmatter(text: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (match === null) return { values: new Map(), body: text };
  const values = new Map<string, string>();
  for (const line of match[1]!.split(/\r?\n/)) {
    const at = line.indexOf(":");
    if (at < 1) continue;
    values.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  return { values, body: text.slice(match[0].length) };
}

function readFrontmatter(path: string): Frontmatter | null {
  return existsSync(path) ? frontmatter(readFileSync(path, "utf8")) : null;
}

function skillDirectories(): string[] {
  return readdirSync(skillsRoot)
    .filter((name) => statSync(join(skillsRoot, name)).isDirectory())
    .filter((name) => existsSync(join(skillsRoot, name, "SKILL.md")))
    .sort();
}

function skillFile(id: string): Frontmatter | null {
  return readFrontmatter(join(skillsRoot, id, "SKILL.md"));
}

function configHome(): string {
  const override = process.env.OPENCODE_CONFIG_DIR?.trim();
  if (override) return override;
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg ? xdg : join(homedir(), ".config"), "opencode");
}

function modelSheet(): string {
  const path = join(configHome(), "pstack-models.md");
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}

function startupContext(): string {
  return readFrontmatter(join(pluginRoot, "opencode", "session-start-context.md"))?.body.trim() ?? "";
}

export default Plugin.define({
  id: "pstack",
  async setup(ctx) {
    const skills = skillDirectories().flatMap((id) => {
      const file = skillFile(id);
      if (file === null) return [];
      const description = file.values.get("description");
      return [{
        id,
        name: file.values.get("name") ?? id,
        ...(description === undefined ? {} : { description }),
        autoinvoke: file.values.get("disable-model-invocation") !== "true" && file.values.get("user-invocable") !== "false",
        body: file.body,
      }];
    });
    await ctx.skill.transform((editor) => {
      for (const skill of skills) {
        editor.add({
          id: Skill.ID.make(skill.id),
          name: Skill.Name.make(skill.name),
          ...(skill.description === undefined ? {} : { description: skill.description }),
          autoinvoke: skill.autoinvoke,
          path: Skill.Info.fields.path.make(join(skillsRoot, skill.id, "SKILL.md")),
          content: skill.body,
        });
      }
    });

    await ctx.agent.transform((editor) => {
      for (const id of ["poteto-agent", "comment-sicko"]) {
        const file = readFrontmatter(join(agentsRoot, `${id}.md`));
        if (file === null) continue;
        const description = file.values.get("description");
        editor.update(id, (agent) => {
          if (description !== undefined) agent.description = description;
          agent.mode = "subagent";
          agent.system = file.body.trim();
          if (id === "comment-sicko") agent.permissions = [
            { action: "*", resource: "*", effect: "allow" },
            { action: "edit", resource: "*", effect: "deny" },
          ];
        });
      }
    });

    await ctx.command.transform((editor) => {
      for (const id of ["poteto-mode", "setup-pstack"]) {
        const file = skillFile(id);
        if (file === null) continue;
        const description = file.values.get("description") ?? `pstack ${id}`;
        editor.add({
          name: `pstack/${id}`,
          description,
          execute: async ({ sessionID, prompt, delivery }) => {
            const { files: promptFiles, agents: promptAgents, skills: promptSkills, ...rest } = prompt;
            const files = promptFiles?.map((file) => ({
              uri: file.uri,
              source: file.source ?? { type: "uri" as const, uri: file.uri },
              ...(file.name === undefined ? {} : { name: file.name }),
              ...(file.description === undefined ? {} : { description: file.description }),
              ...(file.mention === undefined ? {} : { mention: file.mention }),
            }));
            const agents = promptAgents?.map((agent) => ({
              name: agent.name,
              ...(agent.mention === undefined ? {} : { mention: agent.mention }),
            }));
            const skills = promptSkills?.map((skill) => ({
              id: skill.id,
              ...(skill.mention === undefined ? {} : { mention: skill.mention }),
            }));
            await ctx.session.prompt({
              ...rest,
              sessionID,
              text: `${file.body}\n\n${prompt.text}`,
              delivery,
              ...(files === undefined ? {} : { files }),
              ...(agents === undefined ? {} : { agents }),
              ...(skills === undefined ? {} : { skills }),
            });
          },
        });
      }
    });

    const started = new Set<string>();
    await ctx.session.hook("context", (event) => {
      if (started.size > 1_000) started.clear();
      if (!started.has(event.sessionID)) {
        started.add(event.sessionID);
        const startup = startupContext();
        if (startup) event.system.push({ type: "text", text: startup });
      }
      const sheet = modelSheet();
      if (sheet) event.system.push({ type: "text", text: `# pstack model configuration\n\n${sheet}` });
    });
  },
});
