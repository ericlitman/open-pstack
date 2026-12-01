import { describe, expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sheetWrite, t3Pick, type T3Snapshot } from '../features/recipes.ts';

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
    ['snapshot copy out of the sheet', { name: 'Bash', input: { command: `cp ${sheet} /tmp/snapshot.md` } }, false],
    ['read with stderr redirected', { name: 'Bash', input: { command: `cat ${sheet} 2>/dev/null` } }, false],
  ])('%s', (_name, tool, expected) => expect(sheetWrite({ id: 't', parent: null, failed: false, ...tool }, sheet)).toBe(expected));
});
