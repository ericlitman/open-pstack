import type { Plugin } from "@opencode/plugin";
import { join } from "node:path";
import {
  agentsRoot,
  modelSheet,
  readFrontmatter,
  skillDirectoryIds,
  skillFile,
  skillsRoot,
  startupContext,
} from "./shared.ts";
import { hooks } from "./v1.ts";

async function setup(ctx: Plugin.Context): Promise<void> {
  const { Skill } = await import("@opencode/plugin");
  const skills = skillDirectoryIds().flatMap((id) => {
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
}

export default {
  id: "pstack",
  setup,
  server: hooks,
};
