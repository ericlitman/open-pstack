/*
  Guards the correction: pstack must load natively in OpenCode 1.x and 2.x.
  V1 calls `server()`, requires `id`, and reads skills from `skills.paths`.
  V2 calls `setup()` and registers through the skill, agent and command domains.
*/

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./index.ts";
import { hooks, type LegacyConfig } from "./v1.ts";
import { skillsRoot } from "./shared.ts";

const restored: (() => void)[] = [];

afterEach(() => {
  while (restored.length > 0) restored.pop()?.();
});

function configHomeWithSheet(sheet: string): void {
  const previous = process.env.OPENCODE_CONFIG_DIR;
  const home = mkdtempSync(join(tmpdir(), "pstack-v1-"));
  writeFileSync(join(home, "pstack-models.md"), sheet);
  process.env.OPENCODE_CONFIG_DIR = home;
  restored.push(() => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_DIR;
    else process.env.OPENCODE_CONFIG_DIR = previous;
    rmSync(home, { recursive: true, force: true });
  });
}

describe("OpenCode version support", () => {
  it("exposes the v2 setup entry and the v1 server entry from one default export", () => {
    expect(plugin.id).toBe("pstack");
    expect(typeof plugin.setup).toBe("function");
    expect(typeof plugin.server).toBe("function");
  });

  it("registers the skill tree through v1 skills.paths and keeps existing sources", async () => {
    const config: LegacyConfig = {
      skills: { paths: ["/existing-skills"], urls: ["https://example.com/skills/"] },
    };
    await hooks().config(config);
    expect(config.skills).toEqual({
      paths: ["/existing-skills", skillsRoot],
      urls: ["https://example.com/skills/"],
    });
  });

  it("converts a v2-style skills array instead of dropping it", async () => {
    const config: LegacyConfig = { skills: ["/existing-skills"] };
    await hooks().config(config);
    expect(config.skills).toEqual({ paths: ["/existing-skills", skillsRoot], urls: [] });
  });

  it("adds the skill root once when the config hook runs twice", async () => {
    const config: LegacyConfig = {};
    const hook = hooks();
    await hook.config(config);
    await hook.config(config);
    expect(config.skills).toEqual({ paths: [skillsRoot], urls: [] });
  });

  it("registers both pstack subagents with their frontmatter descriptions", async () => {
    const config: LegacyConfig = { agent: { "poteto-agent": { model: "kimi/k2" } } };
    await hooks().config(config);
    expect(config.agent?.["poteto-agent"]?.mode).toBe("subagent");
    expect(config.agent?.["poteto-agent"]?.model).toBe("kimi/k2");
    expect(config.agent?.["poteto-agent"]?.description).toContain("poteto-mode");
    expect(config.agent?.["poteto-agent"]?.prompt).toContain("Poteto subagent");
    expect(config.agent?.["comment-sicko"]?.mode).toBe("subagent");
    expect(config.agent?.["comment-sicko"]?.permission).toEqual({ edit: "deny" });
  });

  it("pushes the v1 slash-command brief and the model sheet into the system prompt", async () => {
    configHomeWithSheet("primary: kimi/k2");
    const output = { system: [] as string[] };
    await hooks()["experimental.chat.system.transform"]({}, output);
    expect(output.system[0]).toContain("/poteto-mode");
    expect(output.system[0]).toContain("no skill tool");
    expect(output.system[1]).toContain("primary: kimi/k2");
  });
});
