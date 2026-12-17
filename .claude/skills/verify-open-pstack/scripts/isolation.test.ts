import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertCodexAuth, linkCodexAuth, linkMuseConfig, removeCodexHome, restoreSetup, snapshotProtectedInstructions, snapshotSetup, verifyProtectedInstructions } from './isolation.ts';

const roots: string[] = [];
const environment = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, GROK_HOME: process.env.GROK_HOME };
afterEach(async () => {
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pstack-isolation-')));
  roots.push(root);
  process.env.HOME = root;
  process.env.CODEX_HOME = join(root, 'daily-codex');
  process.env.CLAUDE_CONFIG_DIR = join(root, 'daily-claude');
  delete process.env.GROK_HOME;
  const home = join(root, 'run');
  for (const directory of [home, process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR]) await mkdir(directory, { mode: 0o700 });
  return { root, home, auth: join(process.env.CODEX_HOME, 'auth.json'), claude: process.env.CLAUDE_CONFIG_DIR };
}

describe('existing native login', () => {
  test('links opaque auth without parsing or copying it and removes only run-owned Codex state', async () => {
    const { home, auth } = await fixture();
    await writeFile(auth, 'opaque non-JSON authentication');
    await linkCodexAuth(home);
    const link = join(home, '.codex/auth.json');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(auth);
    await assertCodexAuth(home);
    await writeFile(join(home, '.codex/state.db'), 'candidate state');
    await writeFile(join(home, 'surface.raw'), 'private evidence');
    await removeCodexHome(home);
    expect(await Bun.file(link).exists()).toBe(false);
    expect(await readFile(auth, 'utf8')).toBe('opaque non-JSON authentication');
    expect(await readFile(join(home, 'surface.raw'), 'utf8')).toBe('private evidence');
  });

  test('defaults to the real HOME Codex login', async () => {
    const { root, home } = await fixture();
    delete process.env.CODEX_HOME;
    await mkdir(join(root, '.codex'));
    await writeFile(join(root, '.codex/auth.json'), 'opaque');
    await linkCodexAuth(home);
    expect(await readlink(join(home, '.codex/auth.json'))).toBe(join(root, '.codex/auth.json'));
  });

  test('missing or non-file source auth refuses keyring-only authentication', async () => {
    const { home, auth } = await fixture();
    await expect(linkCodexAuth(home)).rejects.toThrow('existing file-based authentication');
    await mkdir(auth);
    await expect(linkCodexAuth(home)).rejects.toThrow('keyring-only authentication');
  });

  test('replaced auth blocks cleanup/publication and preserves the operator source', async () => {
    const { home, auth } = await fixture();
    await writeFile(auth, 'operator login');
    await linkCodexAuth(home);
    const link = join(home, '.codex/auth.json');
    await rm(link); await writeFile(link, 'replacement');
    await expect(assertCodexAuth(home)).rejects.toThrow('stop and report before publication');
    await expect(removeCodexHome(home)).rejects.toThrow('Codex replaced or redirected auth.json');
    expect(await readFile(auth, 'utf8')).toBe('operator login');
    expect(await readFile(link, 'utf8')).toBe('replacement');
  });

  test('links existing operator Muse config files into run-owned XDG config without copying', async () => {
    const { root, home } = await fixture();
    process.env.XDG_CONFIG_HOME = join(root, 'daily-config');
    const settings = join(root, 'daily-config/muse/settings.json');
    await mkdir(join(root, 'daily-config/muse'), { recursive: true });
    await writeFile(settings, 'operator transport');
    await linkMuseConfig(home);
    const link = join(home, '.config/muse/settings.json');
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readlink(link)).toBe(settings);
    expect(await Bun.file(join(home, '.config/muse/auth.json')).exists()).toBe(false);
  });

  test('redirected run-owned Codex directory is refused without touching the source', async () => {
    const { home, auth } = await fixture();
    await writeFile(auth, 'operator login');
    await symlink(process.env.CODEX_HOME!, join(home, '.codex'));
    await expect(linkCodexAuth(home)).rejects.toThrow('Codex state directory redirected');
    expect(await readFile(auth, 'utf8')).toBe('operator login');
  });
});

describe('setup-only snapshot and restoration', () => {
  test('restores both files byte-exact including binary bytes and restores absence', async () => {
    const { claude } = await fixture();
    const models = join(claude, 'pstack-models.md'), instructions = join(claude, 'CLAUDE.md');
    const original = Buffer.from([0, 255, 13, 10, 65]);
    await writeFile(models, original);
    const snapshot = await snapshotSetup();
    await writeFile(models, 'setup mutation'); await writeFile(instructions, 'new setup instructions');
    await restoreSetup(snapshot);
    expect(await readFile(models)).toEqual(original);
    expect(await Bun.file(instructions).exists()).toBe(false);
  });

  test('restores all default and custom setup targets, including absence', async () => {
    const { root, claude } = await fixture();
    const directories = [join(root, '.claude'), join(root, '.codex'), claude, process.env.CODEX_HOME!];
    const original = Buffer.from([0, 255, 13, 10, 65]);
    for (const directory of directories) {
      await mkdir(directory, { recursive: true });
      for (const name of ['pstack-models.md', 'CLAUDE.md']) await writeFile(join(directory, name), original);
    }
    await mkdir(join(root, '.grok/rules'), { recursive: true });
    const snapshot = await snapshotSetup();
    expect(snapshot).toHaveLength(13);
    for (const { path } of snapshot) await writeFile(path, 'setup mutation');
    await restoreSetup(snapshot);
    for (const directory of directories) {
      for (const name of ['pstack-models.md', 'CLAUDE.md']) expect(await readFile(join(directory, name))).toEqual(original);
      expect(await Bun.file(join(directory, 'AGENTS.md')).exists()).toBe(false);
    }
    expect(await Bun.file(join(root, '.grok/rules/pstack-models.md')).exists()).toBe(false);
    process.env.CLAUDE_CONFIG_DIR = directories[0]; process.env.CODEX_HOME = directories[1];
    expect(await snapshotSetup()).toHaveLength(7);
  });

  test('an empty GROK_HOME snapshots the default Grok sheet, as setup resolves it', async () => {
    const { root } = await fixture();
    process.env.GROK_HOME = '';
    const sheet = join(root, '.grok/rules/pstack-models.md');
    await mkdir(join(root, '.grok/rules'), { recursive: true });
    await writeFile(sheet, 'operator sheet');
    const snapshot = await snapshotSetup();
    expect(snapshot.map(entry => entry.path)).toContain(sheet);
    await writeFile(sheet, 'setup mutation');
    await restoreSetup(snapshot);
    expect(await readFile(sheet, 'utf8')).toBe('operator sheet');
  });

  test('restores the Grok sheet under GROK_HOME byte for byte', async () => {
    const { root } = await fixture();
    process.env.GROK_HOME = join(root, 'daily-grok');
    const sheet = join(root, 'daily-grok/rules/pstack-models.md'), original = Buffer.from('# pstack model configuration\r\n\x00');
    await mkdir(join(root, 'daily-grok/rules'), { recursive: true });
    await writeFile(sheet, original, { mode: 0o640 });
    const snapshot = await snapshotSetup();
    await writeFile(sheet, 'setup rewrite');
    await restoreSetup(snapshot);
    expect(await readFile(sheet)).toEqual(original);
    expect((await lstat(sheet)).mode & 0o777).toBe(0o640);
    expect(await Bun.file(join(root, '.grok/rules/pstack-models.md')).exists()).toBe(false);
  });

  test('defaults to HOME/.claude and restores deleted existing files', async () => {
    const { root } = await fixture();
    delete process.env.CLAUDE_CONFIG_DIR;
    const directory = join(root, '.claude'); await mkdir(directory);
    const path = join(directory, 'CLAUDE.md'); await writeFile(path, 'original\r\n');
    const snapshot = await snapshotSetup();
    await rm(path);
    await restoreSetup(snapshot);
    expect(await readFile(path, 'utf8')).toBe('original\r\n');
  });

  test('restores an operator-linked CLAUDE.md as the same link with its target bytes', async () => {
    const { root, claude } = await fixture();
    const path = join(claude, 'CLAUDE.md'), target = join(root, 'config-repo-CLAUDE.md');
    await writeFile(target, 'operator instructions\n');
    await symlink(target, path);
    const snapshot = await snapshotSetup();
    await writeFile(path, 'setup appended an import\n');
    await restoreSetup(snapshot);
    expect(await readlink(path)).toBe(target);
    expect(await readFile(target, 'utf8')).toBe('operator instructions\n');
    await rm(path); await writeFile(path, 'setup replaced the link');
    await restoreSetup(snapshot);
    expect(await readlink(path)).toBe(target);
  });

  test('fails restoration when an intermediate link in the chain was redirected', async () => {
    const { root, claude } = await fixture();
    const current = join(root, 'current'), other = join(root, 'other');
    await mkdir(join(root, 'v1')); await mkdir(other);
    await writeFile(join(root, 'v1/CLAUDE.md'), 'operator instructions\n'); await writeFile(join(other, 'CLAUDE.md'), 'redirected\n');
    await symlink(join(root, 'v1'), current);
    await symlink(join(current, 'CLAUDE.md'), join(claude, 'CLAUDE.md'));
    const snapshot = await snapshotSetup();
    await rm(current); await symlink(other, current);
    await expect(restoreSetup(snapshot)).rejects.toThrow('verification failed');
  });

  test('rejects links that appear during the run without following redirected files', async () => {
    const { root, claude } = await fixture();
    const path = join(claude, 'pstack-models.md'), external = join(root, 'external');
    await writeFile(external, 'untouched');
    await writeFile(path, 'original');
    const snapshot = await snapshotSetup();
    await rm(path); await symlink(external, path);
    await expect(restoreSetup(snapshot)).rejects.toThrow('regular file');
    expect(await readFile(external, 'utf8')).toBe('untouched');
  });

  test('non-file setup mutations fail restoration instead of publishing success', async () => {
    const { claude } = await fixture();
    const snapshot = await snapshotSetup();
    await mkdir(join(claude, 'CLAUDE.md'));
    await expect(restoreSetup(snapshot)).rejects.toThrow('regular file');
  });

  test('skips rewriting an unchanged shared symlink target while preserving mtime and inode', async () => {
    const { root, claude } = await fixture();
    const shared = join(root, 'shared-global.md');
    await writeFile(shared, 'shared operator guidance\n');
    const past = new Date('2021-02-03T04:05:06.000Z');
    await utimes(shared, past, past);
    const before = await lstat(shared);
    await symlink(shared, join(claude, 'CLAUDE.md'));
    await symlink(shared, join(process.env.CODEX_HOME!, 'AGENTS.md'));
    const legacy = join(claude, 'pstack-models.md');
    await writeFile(legacy, 'legacy sheet\n');
    const snapshot = await snapshotSetup();

    await writeFile(legacy, 'mutated legacy sheet\n');
    await writeFile(join(claude, 'AGENTS.md'), 'created during setup\n');
    await restoreSetup(snapshot);

    const after = await lstat(shared);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await readFile(legacy, 'utf8')).toBe('legacy sheet\n');
    expect(await Bun.file(join(claude, 'AGENTS.md')).exists()).toBe(false);
  });
});

describe('protected instruction fingerprints', () => {
  test('verifies unchanged symlinked, regular, and absent instruction files without mutating them', async () => {
    const { root } = await fixture();
    const shared = join(root, 'agent-guidance-global.md');
    await writeFile(shared, 'immutable global rules\n', { mode: 0o600 });
    const past = new Date('2022-05-06T07:08:09.000Z');
    await utimes(shared, past, past);
    for (const dir of ['.claude', '.codex', '.gemini/config']) await mkdir(join(root, dir), { recursive: true });
    await symlink(shared, join(root, '.claude/CLAUDE.md'));
    await symlink(shared, join(root, '.codex/AGENTS.md'));
    await symlink(shared, join(root, '.gemini/config/GEMINI.md'));

    const beforeShared = await lstat(shared);
    const snapshot = await snapshotProtectedInstructions();
    expect(snapshot).toHaveLength(5);
    expect(snapshot[0]).toEqual({ path: join(root, '.claude/CLAUDE.md'), present: true, link: shared, target: shared, mode: 0o600, sha256: expect.any(String) });
    expect(snapshot[3]).toEqual({ path: join(root, '.gemini/config/AGENTS.md'), present: false });
    expect(snapshot[4]).toEqual({ path: join(root, '.gemini/config/rules/pstack-models.md'), present: false });

    await verifyProtectedInstructions(snapshot);
    const afterShared = await lstat(shared);
    expect(afterShared.ino).toBe(beforeShared.ino);
    expect(afterShared.mtimeMs).toBe(beforeShared.mtimeMs);
  });

  test('detects content change, mode change, link redirection, creation, deletion, and daily agy model sheet writes without restoring', async () => {
    const { root } = await fixture();
    const shared = join(root, 'agent-guidance-global.md');
    await writeFile(shared, 'immutable global rules\n', { mode: 0o600 });
    for (const dir of ['.claude', '.codex', '.gemini/config/rules']) await mkdir(join(root, dir), { recursive: true });
    await symlink(shared, join(root, '.claude/CLAUDE.md'));
    await writeFile(join(root, '.codex/AGENTS.md'), 'codex rules\n');
    const dailyAgySheet = join(root, '.gemini/config/rules/pstack-models.md');
    const daily = '---\ntrigger: always_on\n---\n\n# operator daily sheet\n';
    await writeFile(dailyAgySheet, daily);

    const base = await snapshotProtectedInstructions();
    expect(base[4]).toEqual({ path: dailyAgySheet, present: true, target: dailyAgySheet, mode: expect.any(Number), sha256: expect.any(String) });

    await chmod(shared, 0o644);
    await expect(verifyProtectedInstructions(base)).rejects.toThrow(`Protected instruction file changed during verification: ${join(root, '.claude/CLAUDE.md')}`);
    await chmod(shared, 0o600);
    await verifyProtectedInstructions(base);

    await writeFile(dailyAgySheet, 'unexpected daily agy sheet mutation\n');
    await expect(verifyProtectedInstructions(base)).rejects.toThrow(`Protected instruction file changed during verification: ${dailyAgySheet}`);
    await writeFile(dailyAgySheet, daily);
    await verifyProtectedInstructions(base);

    await writeFile(join(root, '.gemini/config/AGENTS.md'), 'unexpected creation\n');
    await expect(verifyProtectedInstructions(base)).rejects.toThrow('Protected instruction file changed');
    expect(await readFile(join(root, '.gemini/config/AGENTS.md'), 'utf8')).toBe('unexpected creation\n');
    await rm(join(root, '.gemini/config/AGENTS.md'));
    await verifyProtectedInstructions(base);

    await writeFile(shared, 'rewritten global rules\n');
    await expect(verifyProtectedInstructions(base)).rejects.toThrow('Protected instruction file changed');
    await writeFile(shared, 'immutable global rules\n');

    const decoy = join(root, 'decoy.md');
    await writeFile(decoy, 'immutable global rules\n');
    await rm(join(root, '.claude/CLAUDE.md'));
    await symlink(decoy, join(root, '.claude/CLAUDE.md'));
    await expect(verifyProtectedInstructions(base)).rejects.toThrow('Protected instruction file changed');

    const afterRedirect = await snapshotProtectedInstructions();
    await rm(join(root, '.codex/AGENTS.md'));
    await expect(verifyProtectedInstructions(afterRedirect)).rejects.toThrow('Protected instruction file changed');
  });
});
