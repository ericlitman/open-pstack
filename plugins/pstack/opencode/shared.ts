import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const pluginRoot = fileURLToPath(new URL("..", import.meta.url));
export const skillsRoot = join(pluginRoot, "skills");
export const agentsRoot = join(pluginRoot, "agents");

export interface Frontmatter {
  readonly values: ReadonlyMap<string, string>;
  readonly body: string;
}

export function frontmatter(text: string): Frontmatter {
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

export function readFrontmatter(path: string): Frontmatter | null {
  return existsSync(path) ? frontmatter(readFileSync(path, "utf8")) : null;
}

export function skillDirectoryIds(): string[] {
  return readdirSync(skillsRoot)
    .filter((name) => statSync(join(skillsRoot, name)).isDirectory())
    .filter((name) => existsSync(join(skillsRoot, name, "SKILL.md")))
    .sort();
}

export function skillFile(id: string): Frontmatter | null {
  return readFrontmatter(join(skillsRoot, id, "SKILL.md"));
}

export function configHome(): string {
  const override = process.env.OPENCODE_CONFIG_DIR?.trim();
  if (override) return override;
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(xdg ? xdg : join(homedir(), ".config"), "opencode");
}

export function modelSheet(): string {
  const path = join(configHome(), "pstack-models.md");
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}

export function startupContext(): string {
  return readFrontmatter(join(pluginRoot, "opencode", "session-start-context.md"))?.body.trim() ?? "";
}
