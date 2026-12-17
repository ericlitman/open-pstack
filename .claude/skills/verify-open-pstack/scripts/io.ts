import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

export type Command = (args: string[], options?: { cwd?: string; env?: Record<string, string>; allowInterrupted?: boolean; mergeStderr?: boolean }) => Promise<string>;
export const interruption = new AbortController();
const activeCommands = new Map<number, Promise<number>>();
let interrupting: Promise<void> | undefined;
export function interruptCommands(signal: 'SIGINT' | 'SIGTERM'): Promise<void> {
  if (interrupting) return interrupting;
  interruption.abort(new Error(`Interrupted by ${signal}`));
  interrupting = (async () => {
    const children = [...activeCommands];
    for (const [pid] of children) {
      try { process.kill(-pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    }
    await Promise.all(children.map(([, exited]) => exited));
  })();
  return interrupting;
}
export const command: Command = async (args, options = {}) => {
  if (!options.allowInterrupted) interruption.signal.throwIfAborted();
  const child = Bun.spawn(args, { cwd: options.cwd, env: options.env, detached: true, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  if (!options.allowInterrupted) activeCommands.set(child.pid, child.exited);
  try {
    const [output, error] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(),
    ]);
    const code = await child.exited;
    if (!options.allowInterrupted) interruption.signal.throwIfAborted();
    if (code !== 0) throw new Error(`${args[0]} failed: ${error}`);
    return options.mergeStderr ? (output && error ? `${output}\n${error}` : output || error) : output;
  } finally {
    activeCommands.delete(child.pid);
  }
};
export function track(pid: number, exited: Promise<number>): () => void {
  activeCommands.set(pid, exited);
  return () => { activeCommands.delete(pid); };
}
export type Session = (args: string[], options: { cwd: string; env: Record<string, string>; input: string; stdout: string; stderr: string }) => Promise<number>;
export const session: Session = async (args, options) => {
  interruption.signal.throwIfAborted();
  const stdout = await open(options.stdout, 'wx', 0o600);
  try {
    const stderr = await open(options.stderr, 'wx', 0o600);
    try {
      const child = Bun.spawn(args, { cwd: options.cwd, env: options.env, detached: true,
        stdin: new Blob([options.input]), stdout: stdout.fd, stderr: stderr.fd });
      activeCommands.set(child.pid, child.exited);
      try {
        const code = await child.exited;
        interruption.signal.throwIfAborted();
        return code;
      } finally { activeCommands.delete(child.pid); }
    } finally { await stderr.close(); }
  } finally { await stdout.close(); }
};
export function grokHome(env: Readonly<Record<string, string | undefined>>): string {
  return env.GROK_HOME || join(env.HOME!, '.grok');
}
export function isolatedEnv(state: string, _harness?: 'claude' | 'codex'): Record<string, string> {
  if (!isAbsolute(state)) throw new Error('Candidate state must be an absolute run-owned directory');
  const { HOME, USER, LOGNAME } = process.env;
  if (!HOME || !isAbsolute(HOME)) throw new Error('Real HOME must be absolute');
  if (!USER || !LOGNAME) throw new Error('Real USER and LOGNAME are required');
  return { PATH: process.env.PATH ?? '', HOME, USER, LOGNAME,
    TMPDIR: join(state, 'tmp'), TERM: process.env.TERM ?? 'xterm-256color',
    XDG_CONFIG_HOME: join(state, '.config'), XDG_CACHE_HOME: join(state, '.cache'),
    GH_CONFIG_DIR: join(state, '.config/gh'),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
    ...(process.env.CLAUDE_CONFIG_DIR !== undefined ? { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR } : {}),
    ...(process.env.GROK_HOME ? { GROK_HOME: process.env.GROK_HOME } : {}),
    CODEX_HOME: join(state, '.codex') };
}
export function stripAgyEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] =>
    entry[1] !== undefined && entry[0] !== 'AGY_CONFIG_DIR' && !entry[0].startsWith('ANTIGRAVITY_')));
}
export function agyEnv(state: string, configHome: string, options: { extra?: Readonly<Record<string, string | undefined>> } = {}): Record<string, string> {
  if (!isAbsolute(configHome)) throw new Error('Antigravity config home must be an absolute run-owned directory');
  const base = stripAgyEnv({ ...isolatedEnv(state), ...(options.extra ? stripAgyEnv(options.extra) : {}) });
  return { ...base, AGY_CONFIG_DIR: configHome };
}
export function agyInstallEnv(installHome: string): Record<string, string> {
  if (!isAbsolute(installHome)) throw new Error('Antigravity install home must be an absolute run-owned directory');
  const { USER, LOGNAME } = process.env;
  if (!USER || !LOGNAME) throw new Error('Real USER and LOGNAME are required');
  return stripAgyEnv({
    PATH: process.env.PATH ?? '',
    HOME: installHome,
    USER,
    LOGNAME,
    TMPDIR: join(installHome, 'tmp'),
    TERM: process.env.TERM ?? 'xterm-256color',
    XDG_CONFIG_HOME: join(installHome, '.config'),
    XDG_CACHE_HOME: join(installHome, '.cache'),
    GH_CONFIG_DIR: join(installHome, '.config/gh'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
  });
}
export async function save(path: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value, null, 2);
  await writeFile(path + '.tmp', json + '\n', { mode: 0o600 });
  await rename(path + '.tmp', path);
}
export async function freshRoot(path: string, repository: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('Output must be an absolute fresh directory outside the repository');
  const parent = await realpath(resolve(path, '..'));
  const root = join(parent, path.split('/').at(-1)!);
  const repo = await realpath(repository);
  if (root === repo || root.startsWith(repo + '/')) throw new Error('Output must be outside the repository');
  await mkdir(root, { mode: 0o700 });
  return root;
}
export function sha256(data: string | Uint8Array): string { return createHash('sha256').update(data).digest('hex'); }
export async function treeHash(root: string, excludePaths: string[] = []): Promise<string> {
  const generated = new Set([
    'skills/poteto-mode/scripts/node_modules',
    'plugins/pstack/skills/poteto-mode/scripts/node_modules',
    '.claude/skills/verify-open-pstack/node_modules',
  ]);
  if (excludePaths.some(path => !generated.has(path))) throw new Error('Only explicit generated dependency directories may be excluded');
  const excluded = new Set(excludePaths);
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('Plugin tree root must be a real directory');
  const entries: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name), entry = relative(root, path);
      if (excluded.has(entry)) continue;
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) throw new Error(`Plugin tree symlink refused: ${path}`);
      if (stat.isDirectory()) await walk(path);
      else if (stat.isFile()) entries.push(`${entry}\0${stat.mode & 0o111 ? '100755' : '100644'}\0${sha256(await readFile(path))}`);
      else throw new Error(`Non-file in plugin tree: ${path}`);
    }
  }
  await walk(root);
  if (!entries.length) throw new Error('Empty plugin tree');
  return sha256(entries.join('\n'));
}
export async function retainedFile(root: string, path: string): Promise<{ path: string; sha256: string }> {
  const output = await realpath(root);
  const actual = await realpath(isAbsolute(path) ? path : join(output, path));
  const state = await realpath(join(output, 'state')).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return join(output, 'state');
  });
  if (!actual.startsWith(output + '/') || actual === state || actual.startsWith(state + '/')) throw new Error('Evidence must be retained outside isolated state, within output');
  const stat = await lstat(actual);
  if (!stat.isFile() || !stat.size) throw new Error('Evidence file must be a nonempty regular file');
  const bytes = await readFile(actual);
  return { path: relative(output, actual), sha256: sha256(bytes) };
}
