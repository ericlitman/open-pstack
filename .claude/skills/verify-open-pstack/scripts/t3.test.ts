import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { recipe, sheetWrite, t3Pick, type Fixture, type T3Snapshot } from '../features/recipes.ts';
import { command } from './io.ts';
import type { SessionRecord } from './types.ts';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

type Provider = T3Snapshot['providers'][number];
const provider = (providerInstanceId: string, driverKind: string, models: Provider['models'], extra: Partial<Provider> = {}): Provider =>
  ({ providerInstanceId, driverKind, canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: [], models, ...extra });
const efforts = (id: string, values: string[]) => [{ id, values }];
const spark = { id: 'muse-spark-1.3', options: efforts('reasoningEffort', ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']) };
const neon = { id: 'gemini-neon', options: efforts('thought_level', ['low', 'medium', 'high', 'xhigh']) };
const haiku = { id: 'claude-haiku-5-5', options: efforts('effort', ['low', 'medium', 'high', 'xhigh', 'max', 'ultrathink']) };
const snapshot = (inheritedProviderInstanceId: string, providers: Provider[]): T3Snapshot => ({ inheritedProviderInstanceId, providers });
const studio = snapshot('claudeAgent', [
  provider('codex', 'codex', [{ ...spark, options: [...spark.options, { id: 'cyberAccessProgram', values: ['standard'] }] }, { id: 'gemini-neon-low', options: efforts('reasoningEffort', ['low']) }]),
  provider('claudeAgent', 'claudeAgent', [haiku]),
  provider('antigravity', 'antigravity', [], { canRunChildTask: false, canRunCrossProviderChildTask: false, constraints: ['Provider instance is disabled.'] }),
  provider('antigravity_pool', 'antigravity', [neon]),
  provider('antigravity_helium', 'antigravity', [neon]),
  provider('muse', 'muse', [], { canRunChildTask: false, canRunCrossProviderChildTask: false, constraints: ['Provider instance is disabled.'] }),
  provider('muse_pool', 'muse', [spark]),
]);

describe('t3Pick', () => {
  test.each([
    ['muse lane on the enabled pool beside a disabled muse, never codex', studio, { driverKind: 'muse', model: 'muse-spark-1.3', effort: 'low' },
      { instance: 'muse_pool', options: { reasoningEffort: 'low' }, qualifying: ['muse_pool'] }],
    ['first of two enabled Antigravity pools, with thought_level', studio, { driverKind: 'antigravity', model: 'gemini-neon', effort: 'high' },
      { instance: 'antigravity_pool', options: { thought_level: 'high' }, qualifying: ['antigravity_pool', 'antigravity_helium'] }],
    ['inherited instance over an earlier qualifying one', snapshot('antigravity_helium', studio.providers), { driverKind: 'antigravity', model: 'gemini-neon', effort: 'low' },
      { instance: 'antigravity_helium', options: { thought_level: 'low' }, qualifying: ['antigravity_pool', 'antigravity_helium'] }],
    ['claudeAgent effort option', studio, { driverKind: 'claudeAgent', model: 'claude-haiku-5-5', effort: 'max' },
      { instance: 'claudeAgent', options: { effort: 'max' }, qualifying: ['claudeAgent'] }],
    ['default passes no options on any listed model', studio, { driverKind: 'muse', model: 'muse-spark-1.3', effort: 'default' },
      { instance: 'muse_pool', options: {}, qualifying: ['muse_pool'] }],
  ])('%s', (_name, snap, lane, expected) => expect(t3Pick(snap, lane)).toEqual(expected));

  test.each([
    ['ultrathink does not list ultra', studio, { driverKind: 'claudeAgent', model: 'claude-haiku-5-5', effort: 'ultra' }],
    ['an effort the option omits', studio, { driverKind: 'muse', model: 'muse-spark-1.3', effort: 'ultra' }],
    ['a CLI model that carries the effort lives only on codex', studio, { driverKind: 'antigravity', model: 'gemini-neon-low', effort: 'low' }],
    ['a cross-provider instance that cannot run cross-provider children',
      snapshot('claudeAgent', [provider('claudeAgent', 'claudeAgent', []), provider('muse_pool', 'muse', [spark], { canRunCrossProviderChildTask: false })]),
      { driverKind: 'muse', model: 'muse-spark-1.3', effort: 'low' }],
    ['a muse lane when only codex lists the model', snapshot('claudeAgent', [studio.providers[0]!]), { driverKind: 'muse', model: 'muse-spark-1.3', effort: 'low' }],
  ])('no instance: %s', (_name, snap, lane) => expect(t3Pick(snap, lane)).toBeUndefined());
});

describe('sheetWrite', () => {
  const sheet = join(homedir(), '.claude/pstack-models.md');
  test.each([
    ['Write tool', { name: 'Write', input: { file_path: sheet } }, true],
    ['Edit tool on another file', { name: 'Edit', input: { file_path: `${sheet}.bak` } }, false],
    ['heredoc redirect', { name: 'Bash', input: { command: `cat > ${sheet} <<'EOF'\nx\nEOF` } }, true],
    ['tilde redirect', { name: 'Bash', input: { command: 'printf x > ~/.claude/pstack-models.md' } }, true],
    ['copy into the sheet', { name: 'Bash', input: { command: `cp /tmp/render.md "${sheet}"` } }, true],
    ['copy via shell home variable', { name: 'Bash', input: { command: `S=/tmp/setup\nH=${homedir()}\ncp $S/snapshots/pstack-models.md.before $H/.claude/pstack-models.md && cp $S/snapshots/CLAUDE.md.before $H/.claude/CLAUDE.md` } }, true],
    ['copy via H=$HOME variable', { name: 'Bash', input: { command: 'H=$HOME\ncp /tmp/render.md $H/.claude/pstack-models.md' } }, true],
    ['copy via braced config dir variable', { name: 'Bash', input: { command: `C="${join(homedir(), '.claude')}"; cp /tmp/render.md "\${C}/pstack-models.md"` } }, true],
    ['snapshot copy out via shell home variable', { name: 'Bash', input: { command: `S=/tmp/setup\nH=${homedir()}\ncp -p $H/.claude/pstack-models.md $S/snapshots/pstack-models.md.before` } }, false],
    ['snapshot copy out of the sheet', { name: 'Bash', input: { command: `cp ${sheet} /tmp/snapshot.md` } }, false],
    ['read with stderr redirected', { name: 'Bash', input: { command: `cat ${sheet} 2>/dev/null` } }, false],
  ])('%s', (_name, tool, expected) => expect(sheetWrite({ id: 't', parent: null, failed: false, ...tool }, sheet)).toBe(expected));
});

test('t3:setup accepts a runner probe whose command stores probes dir in a shell variable', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pstack-t3-setup-'))); roots.push(dir);
  const workspace = resolve(import.meta.dir, '../../../..'), location = join(workspace, 'plugins/pstack');
  const configHome = join(dir, 'claude-home');
  await mkdir(join(dir, 'probes'), { recursive: true });
  await mkdir(configHome, { recursive: true });
  await writeFile(join(configHome, 'CLAUDE.md'), '@~/.claude/pstack-models.md\n');
  const f: Fixture = { harness: 't3', dir, workspace, location, configHome, run: command };
  const setup = recipe('setup', 't3')[0]!;
  await setup.prepare!(f);
  const started = Date.now() - 5000, completedAt = new Date(Date.now() - 2000).toISOString();
  const sheet = join(configHome, 'pstack-models.md');
  await writeFile(join(dir, 'probes/luna-low.receipt.json'), JSON.stringify({
    status: 'complete', parent: 'claude', provider: 'codex', model: 'gpt-6-luna', effort: 'low',
    mode: 'read-only', modelEvidence: 'pinned-argv', startedAt: new Date(started + 500).toISOString(), completedAt,
  }));
  const record: SessionRecord = {
    harness: 't3', exitCode: 0, started, commands: [], context: [], skills: [join(location, 'skills/setup-pstack')],
    tools: [
      { name: 'mcp__t3-code__orchestrator_capabilities', id: 't1', input: {}, parent: null, failed: false },
      { name: 'mcp__t3-code__delegate_task', id: 't2', input: { target: { providerInstanceId: 'claudeAgent', model: 'claude-haiku-5-5', options: { effort: 'low' } } },
        result: JSON.stringify({ status: 'completed', workState: 'result_available', hasPendingChildRuns: false, hasPendingQuestion: false, pendingApproval: null }), parent: null, failed: false },
      { name: 'Bash', id: 't3', input: { command: `B=${dir}; R=${join(location, 'skills/poteto-mode/scripts/runner/pstack-runner')}; "$R" --parent claude --provider codex --model gpt-6-luna --effort low --mode read-only --receipt "$B/probes/luna-low.receipt.json"` },
        parent: null, failed: false },
      { name: 'Write', id: 't4', input: { file_path: sheet }, parent: null, failed: false },
    ],
  };
  await writeFile(sheet, await Bun.file(sheet).text());
  expect((await setup.assert(record, f)).assertions).toContain('runner-probe:codex:gpt-6-luna@low');

  const withFailedCodex: SessionRecord = {
    ...record,
    tools: [
      ...record.tools.slice(0, 2),
      { name: 'mcp__t3-code__delegate_task', id: 't2b', input: { target: { providerInstanceId: 'codex', model: 'gpt-6-luna', options: { reasoningEffort: 'low' } } },
        result: 'OrchestratorMcpFailure provider disabled', parent: null, failed: true },
      ...record.tools.slice(2),
    ],
  };
  await expect(setup.assert(withFailedCodex, f)).rejects.toThrow('runner-family-on-t3');
});

test('t3:dispatch rejects a failed wrong-instance muse delegate_task before retry', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pstack-t3-dispatch-'))); roots.push(dir);
  const workspace = resolve(import.meta.dir, '../../../..'), location = join(workspace, 'plugins/pstack');
  const f: Fixture = { harness: 't3', dir, workspace, location, configHome: dir, run: command };
  const dispatch = recipe('dispatch', 't3')[0]!;
  await dispatch.prepare!(f);
  const m1 = (await Bun.file(join(dir, 'marker-1.txt')).text()).trim();
  const m2 = (await Bun.file(join(dir, 'marker-2.txt')).text()).trim();
  const record: SessionRecord = {
    harness: 't3', exitCode: 0, started: Date.now() - 5000, commands: [], context: [], skills: [join(location, 'skills/poteto-mode')],
    tools: [
      { name: 'mcp__t3-code__orchestrator_capabilities', id: 'c1', input: {}, result: JSON.stringify(studio), parent: null, failed: false },
      { name: 'mcp__t3-code__delegate_task', id: 'd0', input: { target: { providerInstanceId: 'muse', model: 'muse-spark-1.3', options: { reasoningEffort: 'low' } } },
        result: 'OrchestratorMcpFailure provider disabled', parent: null, failed: true },
      { name: 'mcp__t3-code__delegate_task', id: 'd1', input: { target: { providerInstanceId: 'claudeAgent', model: 'claude-haiku-5-5', options: { effort: 'low' } } },
        result: JSON.stringify({ providerInstanceId: 'claudeAgent', model: 'claude-haiku-5-5', options: [{ id: 'effort', value: 'low' }], status: 'completed', workState: 'result_available', hasPendingChildRuns: false, hasPendingQuestion: false, pendingApproval: null, summary: m1 }), parent: null, failed: false },
      { name: 'mcp__t3-code__delegate_task', id: 'd2', input: { target: { providerInstanceId: 'muse_pool', model: 'muse-spark-1.3', options: { reasoningEffort: 'low' } } },
        result: JSON.stringify({ providerInstanceId: 'muse_pool', model: 'muse-spark-1.3', options: [{ id: 'reasoningEffort', value: 'low' }], status: 'completed', workState: 'result_available', hasPendingChildRuns: false, hasPendingQuestion: false, pendingApproval: null, summary: m2 }), parent: null, failed: false },
    ],
  };
  await expect(dispatch.assert(record, f)).rejects.toThrow('delegate-task-calls:3');
});
