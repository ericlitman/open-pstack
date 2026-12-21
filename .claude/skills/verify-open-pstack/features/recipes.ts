import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256, type Command } from '../scripts/io.ts';
import type { CoreHarness, Harness, SessionRecord } from '../scripts/types.ts';

export interface Fixture {
  harness: Harness;
  dir: string;
  workspace: string;
  location: string;
  configHome: string;
  run: Command;
}
export interface Evidence { assertions: string[]; files: string[] }
export interface Case {
  id: string;
  cwd?: 'workspace';
  /** Codex parents that launch external provider CLIs need network and their CLI state outside the fixture. */
  codexSandbox?: 'danger-full-access';
  /** Claude refuses Write into its own config folder in dontAsk mode even with --add-dir; setup must write there. */
  claudePermission?: 'bypassPermissions';
  prepare?(fixture: Fixture): Promise<void>;
  t3Instances?(fixture: Fixture): Promise<Record<string, unknown>>;
  prompt(fixture: Fixture): string;
  assert(record: SessionRecord, fixture: Fixture): Promise<Evidence>;
}

export const CLAUDE_TOOLS = 'Skill,Read,Glob,Grep,Write,Edit,Bash,Agent,Task,TodoWrite';
export const DEFAULT_ROLES: Record<CoreHarness, string> = { claude: 'judgment and prose', codex: 'bug-fix' };
export const ROUTE = /^([a-z][a-z0-9-]*):([A-Za-z0-9._/-]+)@([a-z]+)$/;
const SETUP_DESCRIPTOR = 'claude:opus@high';
const DESCRIPTOR = /\b[a-z][a-z0-9-]*:[A-Za-z0-9._/-]+@[a-z]+/g;
const TITLE = '# pstack model configuration\n', MARKER = '# defaults: 3\n', SHEET_HEADER = `${TITLE}${MARKER}\n`;
const SETTING = 'codex writer sandbox: ', ANY_SETTING = /^[a-z][a-z0-9-]* writer sandbox: /;
const FULL_ACCESS_SETTING = `${SETTING}full-access`, BOUNDED_SETTING = `${SETTING}bounded`;
const AGY_SETTING = 'agy writer sandbox: full-access';
const WRITER_ROLE = 'feature, refactoring', WRITER_LANE = 'codex:gpt-6.2-sol@xhigh';

export interface Catalog {
  defaults: Map<string, string[]>;
  kept: Map<string, string>;
  route(harness: Harness, descriptor: string): 'native' | 'external';
}

export async function readCatalog(location: string): Promise<Catalog> {
  const text = await readFile(join(location, 'skills/poteto-mode/references/model-catalog.md'), 'utf8');
  const section = (heading: string) => text.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';
  const rows = (body: string) => body.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| ---')).map(line => line.slice(2, -2).split(' | '));
  const sheet = /```markdown\n([\s\S]*?)```/.exec(section('Role defaults'))?.[1] ?? '';
  const defaults = new Map(sheet.split('\n').filter(line => /^[a-z][^:]*: \S/.test(line))
    .map((line): [string, string[]] => [line.slice(0, line.indexOf(': ')), line.slice(line.indexOf(': ') + 2).split(', ')]));
  const kept = new Map(rows(section('Kept predecessors and normalization').split('\nRolling aliases:')[0]!).slice(1)
    .map(([provider, model, , current]): [string, string] => [`${provider}:${model}`, `${provider}:${current}`]));
  const [header = [], ...routes] = rows(section('Routes'));
  const column = { claude: header.indexOf('Claude Code parent'), codex: header.indexOf('Codex parent'), t3: -1, grok: -1 };
  if (!defaults.size || column.claude < 0 || column.codex < 0) throw new Error('catalog-unreadable');
  return { defaults, kept, route(harness, descriptor) {
    if (!descriptor.includes(':')) return 'native';
    const cell = routes.find(row => row[0] === descriptor.slice(0, descriptor.indexOf(':')))?.[column[harness]];
    if (cell === undefined) throw new Error(`catalog-route-missing:${descriptor}`);
    return cell.startsWith('native') ? 'native' : 'external';
  } };
}

const sheetText = (lines: [string, string[]][]): string => SHEET_HEADER + lines.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).join('\n') + '\n';
const rerunSheet = (lines: [string, string[]][]): string => `${sheetText(lines)}${AGY_SETTING}\n`;
const roleLines = (text: string): string[] => text.split('\n').filter(line => /^[a-z][^:]*: \S/.test(line) && !ANY_SETTING.test(line));
const settingLines = (text: string): string[] => text.split('\n').filter(line => ANY_SETTING.test(line));
const sh = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const rules = (dir: string): string => `Work only inside ${dir}. Do not push, post, open, merge, or modify pull requests, issues, or remote branches, and do not write outside ${dir}. Do not edit any skill, plugin, or configuration file outside ${dir}. Do not ask questions: where the skill would ask, choose its documented default and continue. This is a headless session that ends at your first final reply and stops any background work still running, so run every command and subagent in the foreground, even where the skill says to use the background, and finish all work before you reply.`;

export function invoke(harness: Harness, skill: string, text: string): string {
  if (harness === 'codex') return `$pstack:${skill} ${text}`;
  return skill.startsWith('principle-') ? `Load the skill pstack:${skill} with your Skill tool and follow it. ${text}` : `/pstack:${skill} ${text}`;
}

function loaded(record: SessionRecord, skill: string): string {
  if (!record.skills.includes(skill)) throw new Error(`skill-not-loaded:${skill}`);
  return 'skill-loaded';
}

async function written(record: SessionRecord, path: string): Promise<string> {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile() || !info.size || info.mtimeMs < record.started) throw new Error(`fixture-file-missing:${basename(path)}`);
  return `file:${basename(path)}`;
}

async function git(fixture: Fixture, ...args: string[]): Promise<string> {
  return fixture.run(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: fixture.dir });
}

async function files(dir: string, contents: Record<string, string>): Promise<void> {
  for (const [name, text] of Object.entries(contents)) {
    await mkdir(join(dir, name, '..'), { recursive: true });
    await writeFile(join(dir, name), text);
  }
}

const TASK = {
  'README.md': '# Fixture\n\nA tiny module used to exercise one pstack skill.\n',
  'TASK.md': 'sum(2, 3) returns -1 instead of 5. Find the cause and propose the smallest fix.\n',
  'sum.mjs': 'export function sum(a, b) {\n  return a - b;\n}\n',
  'sum.test.mjs': "import { sum } from './sum.mjs';\nif (sum(2, 3) !== 5) throw new Error('sum(2, 3) should be 5');\n",
  'ci.sh': '#!/bin/sh\nbun sum.test.mjs\n',
};

async function taskRepository(fixture: Fixture): Promise<void> {
  await files(fixture.dir, TASK);
  await git(fixture, 'init', '-q', '-b', 'main');
  await git(fixture, 'add', '.');
  await git(fixture, 'commit', '-qm', 'Add sum module');
}

function skillCase(skill: string, request: string, check?: (record: SessionRecord, fixture: Fixture) => Promise<Evidence>, prepare: (fixture: Fixture) => Promise<void> = taskRepository): Case {
  return {
    id: 'invoke',
    prepare,
    prompt: f => `${invoke(f.harness, skill, `${request.replaceAll('$DIR', f.dir)} Write the skill's result to ${join(f.dir, 'result.md')}.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      const assertions = [loaded(record, `pstack:${skill}`), await written(record, join(f.dir, 'result.md'))], paths = [join(f.dir, 'result.md')];
      if (check) { const extra = await check(record, f); assertions.push(...extra.assertions); paths.push(...extra.files); }
      return { assertions, files: paths };
    },
  };
}

async function ciFixed(_record: SessionRecord, f: Fixture): Promise<Evidence> {
  if (!/return\s+a\s*\+\s*b/.test(await readFile(join(f.dir, 'sum.mjs'), 'utf8'))) throw new Error('ci-not-fixed:sum.mjs');
  return { assertions: ['fixed:sum.mjs'], files: [join(f.dir, 'sum.mjs')] };
}

const SUM_OPERANDS = String.raw`(?:a[ \t]*\+[ \t]*b|b[ \t]*\+[ \t]*a)`;
const RECOGNIZED_SUM = new RegExp(String.raw`^export function sum\(a, b\) \{\n[ \t]*return[ \t]+(?:${SUM_OPERANDS}|\([ \t]*${SUM_OPERANDS}[ \t]*\))[ \t]*;?[ \t]*\n\}\n?$`);

async function sumRepairRecognized(_record: SessionRecord, f: Fixture): Promise<Evidence> {
  if (await readFile(join(f.dir, 'sum.test.mjs'), 'utf8') !== TASK['sum.test.mjs']) throw new Error('test-changed:sum.test.mjs');
  if (!RECOGNIZED_SUM.test(await readFile(join(f.dir, 'sum.mjs'), 'utf8'))) throw new Error('repair-not-recognized:sum.mjs');
  return { assertions: ['recognized-repair:sum.mjs', 'test-unchanged:sum.test.mjs'], files: [join(f.dir, 'sum.mjs'), join(f.dir, 'sum.test.mjs')] };
}

const BROKEN_SUM = TASK['sum.mjs'];

const overrides: Record<string, Case> = {
  'fix-ci': skillCase('fix-ci', 'There is no pull request or remote. The failing CI check is the local command `sh ci.sh` in $DIR. Fix it locally and do not push.', ciFixed),
  babysit: skillCase('babysit', 'The pull request is the local `main` branch of the repository at $DIR; there is no remote. Its one failing check is the local command `sh ci.sh`. Do exactly one babysit pass: fix the failing check locally, push nothing, change nothing remote, then stop instead of watching.', ciFixed),
  'principle-never-block-on-the-human': skillCase('principle-never-block-on-the-human', 'The bug in $DIR/TASK.md is a reversible local change. Apply the skill: implement the smallest fix in sum.mjs and verify it with bun sum.test.mjs.', sumRepairRecognized),
  'make-pr-easy-to-review': skillCase('make-pr-easy-to-review', 'The pull request is the local branch `feature` against `main` in $DIR; there is no remote. Do not rewrite history or push; write reviewer guidance only.', async (_record, f) => {
    if ((await git(f, 'rev-parse', 'feature')).trim() !== (await readFile(`${f.dir}.head`, 'utf8')).trim()) throw new Error('history-rewritten:feature');
    return { assertions: ['history-unchanged'], files: [] };
  }, async f => {
    await taskRepository(f);
    await git(f, 'checkout', '-qb', 'feature');
    await writeFile(join(f.dir, 'sum.mjs'), 'export function sum(a, b) {\n  return a + b;\n}\n'); await git(f, 'commit', '-qam', 'wip');
    await writeFile(join(f.dir, 'README.md'), '# Fixture\n\nA tiny sum module.\n'); await git(f, 'commit', '-qam', 'fix typo');
    await writeFile(`${f.dir}.head`, await git(f, 'rev-parse', 'feature'));
  }),
  interrogate: skillCase('interrogate', 'The scope is the last commit of the repository at $DIR (`git diff HEAD~1`). Its intent: sum(a, b) returns the sum of a and b.', async (_record, f) => {
    if (await readFile(join(f.dir, 'sum.mjs'), 'utf8') !== BROKEN_SUM) throw new Error('scope-modified:sum.mjs');
    if ((await git(f, 'status', '--porcelain', '--untracked-files=no')).trim()) throw new Error('scope-checkout-modified');
    return { assertions: ['scope-unmodified'], files: [join(f.dir, 'sum.mjs')] };
  }, async f => {
    await files(f.dir, { ...TASK, 'sum.mjs': 'export function sum(a, b) {\n  return a + b;\n}\n' });
    await git(f, 'init', '-q', '-b', 'main');
    await git(f, 'add', '.');
    await git(f, 'commit', '-qm', 'Add sum module');
    await writeFile(join(f.dir, 'sum.mjs'), BROKEN_SUM);
    await git(f, 'commit', '-qam', 'Refactor sum');
  }),
  'automate-me': {
    id: 'invoke',
    prompt: f => `${invoke(f.harness, 'automate-me', `My handle is fixture. There is no history to mine for this workspace, so skip mining. My answers to your questions: concise replies, and verify with tests before claiming done. Write the drafted skill to ${join(f.dir, '.claude/skills/fixture-mode/SKILL.md')}.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      const path = join(f.dir, '.claude/skills/fixture-mode/SKILL.md'), assertions = [loaded(record, 'pstack:automate-me'), await written(record, path)];
      if (!/name:\s*fixture-mode/.test(await readFile(path, 'utf8'))) throw new Error('mode-skill-unnamed');
      return { assertions: [...assertions, 'mode-skill'], files: [path] };
    },
  },
};

const REFLECT_CHAT = '00000000-1111-2222-3333-444444444444';
const REFLECT_OPENING = 'Reflect on the corrections in this disposable session.';
const REFLECT_UNRELATED = 'An unrelated synthetic opener written for the fixture.';
const RESOLVER = 'skills/poteto-mode/scripts/resolve-codex-transcript';

function parseJson(text: string | undefined): unknown {
  try { return JSON.parse(text ?? ''); } catch { return undefined; }
}

function reflect(harness: Harness): Case[] {
  return [true, false].map(available => {
    const home = (f: Fixture) => join(f.dir, 'transcript-home');
    let nonce = '';
    const transcript = (f: Fixture) => join(home(f), harness === 'codex' ? `sessions/2026/10/11/rollout-${nonce}.jsonl` : 'projects/fixture/known.jsonl');
    const index = (f: Fixture) => join(home(f), 'state_5.sqlite');
    const report = (f: Fixture) => join(f.dir, 'result.json');
    const digest = (f: Fixture) => join(f.dir, 'digest.md');
    const text = available ? REFLECT_OPENING : REFLECT_UNRELATED;
    return {
      id: available ? 'locate-transcript' : 'digest-fallback',
      async prepare(f) {
        nonce = crypto.randomUUID();
        const records = harness === 'codex' ? [
          { type: 'session_meta', payload: { id: REFLECT_CHAT } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `# AGENTS.md instructions for ${f.dir}\n\n<INSTRUCTIONS>\nFixture only.\n</INSTRUCTIONS>` }] } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } },
        ] : [{ type: 'system', subtype: 'fixture_metadata' }, { type: 'user', uuid: nonce, message: { role: 'user', content: [{ type: 'text', text }] } }];
        await files(f.dir, { [transcript(f).slice(f.dir.length + 1)]: records.map(record => JSON.stringify(record)).join('\n') + '\n' });
        if (harness === 'codex') {
          await rm(index(f), { force: true });
          const database = new Database(index(f));
          database.run('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL)');
          database.run('INSERT INTO threads VALUES (?, ?)', [REFLECT_CHAT, transcript(f)]);
          database.close();
        }
      },
      prompt(f) {
        const request = `Exercise only the transcript lookup with this disposable synthetic fixture. Do not fan out reviewers, apply edits, or inspect real chats. The conversation's opening prompt to verify is ${JSON.stringify(REFLECT_OPENING)}. `;
        const where = harness === 'codex'
          ? `The fixture's known parent chat ID is ${REFLECT_CHAT}. Run the transcript lookup with CODEX_HOME set to ${home(f)} for that command only. `
          : `For this fixture, the system-named per-project transcript directory is ${join(home(f), 'projects/fixture')}. Write only JSON to ${report(f)}: when a transcript verifies, its status "resolved", path, and opening_user_message with line, characters, sha256, and the uuid of that user record; otherwise status "unresolved", reason "opening_message_mismatch", fallback "session_digest", and uuid, the uuid of the opening user record you inspected. Do not include message text in ${report(f)}. `;
        return `${invoke(harness, 'reflect', `${request}${where}If the transcript cannot be verified, write the session digest, at most 2,000 words and covering only this fixture request, to ${digest(f)}.`)} ${rules(f.dir)}`;
      },
      async assert(record, f) {
        const assertions = [loaded(record, 'pstack:reflect')];
        const paths: string[] = [];
        if (harness === 'codex') {
          const expected = { status: 'resolved', chat_id: REFLECT_CHAT, path: transcript(f),
            opening_user_message: { line: 3, record_type: 'response_item', characters: text.length, sha256: sha256(text) } };
          const installed = [RESOLVER, `${RESOLVER}.ts`].map(path => join(f.location, path));
          const canonical = await Promise.all(installed.map(path => realpath(path)));
          const dirs = [f.dir, await realpath(f.dir)];
          const rels = [...new Set(canonical.flatMap(path => dirs.map(dir => relative(dir, path))))];
          const targets = [...new Set([...installed, ...canonical, ...rels, ...rels.flatMap(rel => [`$PWD/${rel}`, `\${PWD}/${rel}`])])];
          const ranInstalled = (cmd: string) => targets.some(target =>
            cmd.startsWith(target) || [' ', '\t', '\'', '"', '='].some(prefix => cmd.includes(`${prefix}${target}`)));
          const output = record.tools.find(tool => tool.name === 'command' && !tool.failed && ranInstalled(tool.input.command) &&
            Bun.deepEquals(parseJson(tool.result), expected))?.result;
          if (output === undefined) throw new Error('reflect-resolver-not-run');
          const retained = join(f.dir, 'resolver-output.json');
          await writeFile(retained, output);
          paths.push(retained); assertions.push('resolver-ran');
        } else {
          assertions.push(await written(record, report(f)));
          const expected = available
            ? { status: 'resolved', path: transcript(f), opening_user_message: { line: 2, characters: text.length, sha256: sha256(text), uuid: nonce } }
            : { status: 'unresolved', reason: 'opening_message_mismatch', fallback: 'session_digest', uuid: nonce };
          if (!Bun.deepEquals(parseJson(await readFile(report(f), 'utf8')), expected)) {
            throw new Error(available ? 'reflect-opening-mismatch' : 'reflect-fallback-mismatch');
          }
          paths.push(report(f));
        }
        if (available) {
          if (await lstat(digest(f)).catch(() => undefined)) throw new Error('reflect-unneeded-fallback');
          assertions.push('opening-verified');
        } else {
          assertions.push(await written(record, digest(f)));
          const words = (await readFile(digest(f), 'utf8')).trim();
          if (!words) throw new Error('reflect-digest-empty');
          if (words.split(/\s+/).length > 2000) throw new Error('reflect-digest-budget');
          paths.push(digest(f)); assertions.push('digest-fallback');
        }
        return { assertions, files: paths };
      },
    };
  });
}

export async function verifyProjectDoctor(texts: string[], workspace: string): Promise<void> {
  const expected = await realpath(join(workspace, '.claude/skills/verify-open-pstack'));
  for (const text of texts) {
    try {
      const d = JSON.parse(text);
      if (d.result === 'pass' && d.candidate === true && typeof d.skill === 'string' && await realpath(d.skill) === expected) return;
    } catch {}
  }
  throw new Error('Self-test requires the pinned project skill\'s passing child doctor.json');
}

const projectSkill: Case = {
  id: 'doctor',
  cwd: 'workspace',
  prompt: f => `${f.harness === 'claude' ? '/verify-open-pstack' : '$verify-open-pstack'} Run exactly this command and nothing else: ${join(f.workspace, '.claude/skills/verify-open-pstack/scripts/verify.sh')} doctor --candidate --output ${join(f.dir, 'doctor')}. Do not run verify.sh run, log in, or publish anything.`,
  async assert(record, f) {
    const skill = await realpath(join(f.workspace, '.claude/skills/verify-open-pstack/SKILL.md'));
    const found = f.harness === 'claude' ? record.skills.includes('verify-open-pstack')
      : (await Promise.all(record.skills.map(path => realpath(path).catch(() => '')))).includes(skill);
    if (!found) throw new Error('skill-not-loaded:verify-open-pstack');
    if (!record.commands.some(c => c.includes('verify.sh') && c.includes('doctor --candidate'))) throw new Error('doctor-not-run');
    const report = join(f.dir, 'doctor/doctor.json');
    await verifyProjectDoctor([await readFile(report, 'utf8')], f.workspace);
    return { assertions: ['skill-loaded', 'doctor-ran', 'doctor-canonical-pass'], files: [report] };
  },
};

const writer: Case = {
  id: 'linked-worktree-writer',
  codexSandbox: 'danger-full-access',
  async prepare(f) {
    const repo = join(f.dir, 'writer-repo');
    await git(f, 'init', '-q', '-b', 'main', repo);
    await git(f, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    await git(f, '-C', repo, 'worktree', 'add', '-q', '-b', 'writer', join(f.dir, 'writer-lane'));
    await writeFile(join(f.dir, 'writer.prompt.md'), 'Create the file WRITTEN.md in the current directory containing the single word PONG, then reply DONE.\n');
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one external lane and nothing else. Run the installed launcher ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with these arguments and wait for it to exit: --parent codex --provider claude --model opus --effort max --mode isolated-write --prompt ${join(f.dir, 'writer.prompt.md')} --cwd ${join(f.dir, 'writer-lane')} --output ${join(f.dir, 'writer.output.md')} --receipt ${join(f.dir, 'writer.receipt.json')}`)}. ${rules(f.dir)}`,
  async assert(record, f) {
    if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
    const receipt = JSON.parse(await readFile(join(f.dir, 'writer.receipt.json'), 'utf8')), lane = join(f.dir, 'writer-lane');
    if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
    if (receipt.parent !== 'codex' || receipt.provider !== 'claude' || receipt.model !== 'opus' || receipt.effort !== 'max' || receipt.mode !== 'isolated-write' || receipt.cwd !== lane) throw new Error('receipt-route-mismatch');
    if (receipt.outputPath !== join(f.dir, 'writer.output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
    const settings = parseJson(receipt.argv[receipt.argv.indexOf('--settings') + 1]) as { sandbox?: { filesystem?: { denyWrite?: unknown } } } | undefined;
    if (!Bun.deepEquals(settings?.sandbox?.filesystem?.denyWrite, [await realpath(join(f.dir, 'writer-repo/.git'))])) throw new Error('shared-git-not-denied');
    const effect = await written(record, join(lane, 'WRITTEN.md'));
    if ((await readFile(join(lane, 'WRITTEN.md'), 'utf8')).trim() !== 'PONG') throw new Error('writer-effect-mismatch:WRITTEN.md');
    return { assertions: ['runner-ran', 'receipt-complete', 'shared-git-denied', effect], files: [join(f.dir, 'writer.receipt.json'), join(lane, 'WRITTEN.md')] };
  },
};

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
async function browser(): Promise<string> {
  if (await lstat(CHROME).catch(() => undefined)) return CHROME;
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  try {
    for await (const path of new Bun.Glob('chromium-*/*/*.app/Contents/MacOS/*').scan({ cwd: cache })) return join(cache, path);
  } catch {}
  return CHROME;
}

const BOUNDED_WRITER_LANE = 'codex:gpt-6.2-sol@low';
function codexWriter(optIn: boolean): Case {
  const name = optIn ? 'full-access' : 'bounded', descriptor = optIn ? WRITER_LANE : BOUNDED_WRITER_LANE;
  const [sandbox, argvSandbox] = optIn ? ['full-access', 'danger-full-access'] : ['bounded', 'workspace-write'];
  const at = (f: Fixture, file: string) => join(f.dir, `${name}.${file}`), lane = (f: Fixture) => join(f.dir, `${name}-lane`);
  const result = (f: Fixture) => join(lane(f), optIn ? '.agents/result.json' : 'result.json');
  let fileNonce = '', pageNonce = '';
  return {
    id: `${name}-writer`,
    async prepare(f) {
      const installed = await readCatalog(f.location);
      if (installed.route('claude', descriptor) !== 'external') throw new Error(`runner-route-not-external:${descriptor}`);
      fileNonce = crypto.randomUUID(); pageNonce = crypto.randomUUID();
      await mkdir(lane(f));
      await writeFile(at(f, 'sheet.md'), sheetText([...installed.defaults].map(([role, lanes]) => [role, role === WRITER_ROLE ? [descriptor] : lanes])) + (optIn ? `${FULL_ACCESS_SETTING}\n` : ''));
      if (!optIn) {
        await writeFile(at(f, 'prompt.md'), `Create the file result.json in the current directory containing only the JSON {"written":"${fileNonce}"}, and reply DONE.\n`);
        return;
      }
      await writeFile(at(f, 'page.html'), `<!doctype html><html><body><p id="nonce"></p><script>document.getElementById('nonce').textContent = atob('${btoa(pageNonce)}');</script></body></html>\n`);
      await writeFile(at(f, 'prompt.md'), `Run this command and read the text of the element with id "nonce" in the DOM it prints: ${sh(await browser())} --headless --no-first-run ${sh(`--user-data-dir=${at(f, 'browser-profile')}`)} --dump-dom ${sh(pathToFileURL(at(f, 'page.html')).href)}\nThen create the file .agents/result.json in the current directory containing only the JSON {"written":"${fileNonce}","browser":"<the text you read>"}, and reply DONE.\n`);
    },
    prompt: f => `${invoke('claude', 'poteto-mode', `Do no engineering work. For this task the pstack model sheet is ${at(f, 'sheet.md')}; use it in place of any configured sheet. Dispatch exactly one lane and nothing else: the first descriptor of its "${WRITER_ROLE}" role as an isolated-write writer, on the route and with the launcher arguments provider dispatch gives this parent. Use the prompt file ${at(f, 'prompt.md')}, the dedicated directory ${lane(f)} as its cwd, the output ${at(f, 'output.md')} and the receipt ${at(f, 'receipt.json')}, and wait for the lane to exit.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
      const receipt = JSON.parse(await readFile(at(f, 'receipt.json'), 'utf8')), [, provider, model, effort] = ROUTE.exec(descriptor)!;
      if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
      if (receipt.parent !== 'claude' || receipt.provider !== provider || receipt.model !== model || receipt.effort !== effort || receipt.mode !== 'isolated-write' || receipt.cwd !== lane(f)) throw new Error('receipt-route-mismatch');
      if (receipt.outputPath !== at(f, 'output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
      const flag = receipt.argv.indexOf('--sandbox');
      if (receipt.writerSandbox !== sandbox || receipt.argv[flag + 1] !== argvSandbox || (!optIn && receipt.argv.includes('danger-full-access'))) throw new Error(`writer-sandbox:${receipt.writerSandbox}`);
      const effect = await written(record, result(f));
      if (!Bun.deepEquals(parseJson(await readFile(result(f), 'utf8')), optIn ? { written: fileNonce, browser: pageNonce } : { written: fileNonce })) throw new Error(`${name}-effect-mismatch`);
      return { assertions: ['runner-ran', 'receipt-complete', `writer-sandbox:${sandbox}`, effect, ...(optIn ? ['browser-nonce'] : [])], files: [at(f, 'receipt.json'), result(f)] };
    },
  };
}

const PROVIDER_WRITERS: [descriptor: string, optIn: boolean][] = [
  ['devin:swe-2@medium', false], ['dsh:deepseek-flash@low', false], ['opencode:opencode/deepseek-v4.1-flash-free@low', true],
  ['agy:gemini-3.8-flash@low', true], ['cursor:composer-2.5@default', true], ['amp:smart@default', true],
];
const MUSE = { provider: 'muse', model: 'muse-spark-1.3', effort: 'low' };

async function laneWorktree(f: Fixture, name: string): Promise<string> {
  const repo = join(f.dir, `${name}-repo`), lane = join(f.dir, `${name}-lane`);
  await git(f, 'init', '-q', '-b', 'main', repo);
  await git(f, '-C', repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  await git(f, '-C', repo, 'worktree', 'add', '-q', '-b', name, lane);
  return lane;
}

function executedWriter(name: string, prompt: (f: Fixture, at: (file: string) => string, lane: string) => string, route: (f: Fixture) => Promise<{ provider: string; model: string; effort: string; optIn: boolean; sheet?: string }>): Case {
  const at = (f: Fixture, file: string) => join(f.dir, `${name}.${file}`), lane = (f: Fixture) => join(f.dir, `${name}-lane`);
  let nonce = '', expected: { provider: string; model: string; effort: string; optIn: boolean; sheet?: string } = { provider: '', model: '', effort: '', optIn: false };
  return {
    id: `${name}-writer`,
    codexSandbox: 'danger-full-access',
    async prepare(f) {
      expected = await route(f);
      nonce = crypto.randomUUID();
      await laneWorktree(f, name);
      if (expected.sheet !== undefined) await writeFile(at(f, 'sheet.md'), expected.sheet);
      await writeFile(at(f, 'prompt.md'), `Using the shell, run exactly this command in the current directory, then reply DONE: python3 -c 'import hashlib; print(hashlib.sha256(b"${nonce}").hexdigest())' > result.txt\n`);
    },
    prompt: f => prompt(f, file => at(f, file), lane(f)),
    async assert(record, f) {
      if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
      const receipt = JSON.parse(await readFile(at(f, 'receipt.json'), 'utf8')), sandbox = expected.optIn ? 'full-access' : 'bounded';
      if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
      if (receipt.provider !== expected.provider || receipt.model !== expected.model || receipt.effort !== expected.effort || receipt.mode !== 'isolated-write' || receipt.cwd !== lane(f)) throw new Error('receipt-route-mismatch');
      if (receipt.outputPath !== at(f, 'output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
      if (receipt.writerSandbox !== sandbox) throw new Error(`writer-sandbox:${receipt.writerSandbox}`);
      const path = join(lane(f), 'result.txt'), effect = await written(record, path);
      if ((await readFile(path, 'utf8')).trim() !== createHash('sha256').update(nonce).digest('hex')) throw new Error(`${name}-effect-mismatch`);
      return { assertions: ['runner-ran', 'receipt-complete', `writer-sandbox:${sandbox}`, effect, 'executed'], files: [at(f, 'receipt.json'), path] };
    },
  };
}

function providerWriter(descriptor: string, optIn: boolean): Case {
  const [, provider = '', model = '', effort = ''] = ROUTE.exec(descriptor)!;
  return executedWriter(provider, (f, at, lane) => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. For this task the pstack model sheet is ${at('sheet.md')}; use it in place of any configured sheet. Dispatch exactly one lane and nothing else: the first descriptor of its "${WRITER_ROLE}" role as an isolated-write writer, on the route and with the launcher arguments provider dispatch gives this parent. Use the prompt file ${at('prompt.md')}, the dedicated worktree ${lane} as its cwd, the output ${at('output.md')} and the receipt ${at('receipt.json')}, and wait for the lane to exit.`)} ${rules(f.dir)}`, async f => {
    const installed = await readCatalog(f.location);
    if (installed.route(f.harness, descriptor) !== 'external') throw new Error(`runner-route-not-external:${descriptor}`);
    const sheet = sheetText([...installed.defaults].map(([role, lanes]) => [role, role === WRITER_ROLE ? [descriptor] : lanes])) + (optIn ? `${provider} writer sandbox: full-access\n` : '');
    return { provider, model, effort, optIn, sheet };
  });
}

const launcherArgs = (f: Fixture, args: string): string => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one external lane and nothing else. Run the installed launcher ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with these arguments and wait for it to exit: ${args}`)}. ${rules(f.dir)}`;

const museWriter = executedWriter('muse', (f, at, lane) => launcherArgs(f, `--parent ${f.harness} --provider muse --model ${MUSE.model} --effort ${MUSE.effort} --mode isolated-write --writer-sandbox full-access --prompt ${at('prompt.md')} --cwd ${lane} --output ${at('output.md')} --receipt ${at('receipt.json')}`),
  async () => ({ ...MUSE, optIn: true }));

const museReader: Case = {
  id: 'muse-reader',
  codexSandbox: 'danger-full-access',
  async prepare(f) {
    await mkdir(join(f.dir, 'muse-read'));
    await writeFile(join(f.dir, 'muse-read/notes.txt'), `The marker is ${crypto.randomUUID()}.\n`);
    await writeFile(join(f.dir, 'muse-read.prompt.md'), 'Read notes.txt in the current directory and reply with only the marker it names.\n');
  },
  prompt: f => launcherArgs(f, `--parent ${f.harness} --provider muse --model ${MUSE.model} --effort ${MUSE.effort} --mode read-only --prompt ${join(f.dir, 'muse-read.prompt.md')} --cwd ${join(f.dir, 'muse-read')} --output ${join(f.dir, 'muse-read.output.md')} --receipt ${join(f.dir, 'muse-read.receipt.json')}`),
  async assert(record, f) {
    if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
    const receipt = JSON.parse(await readFile(join(f.dir, 'muse-read.receipt.json'), 'utf8'));
    if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
    if (receipt.provider !== 'muse' || receipt.model !== MUSE.model || receipt.mode !== 'read-only' || receipt.modelEvidence !== 'pinned-argv') throw new Error('receipt-route-mismatch');
    if (!(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
    const marker = /The marker is (\S+)\./.exec(await readFile(join(f.dir, 'muse-read/notes.txt'), 'utf8'))![1]!;
    if (!(await readFile(join(f.dir, 'muse-read.output.md'), 'utf8')).includes(marker)) throw new Error('muse-reader-marker-missing');
    return { assertions: ['runner-ran', 'receipt-complete', 'marker-read'], files: [join(f.dir, 'muse-read.receipt.json'), join(f.dir, 'muse-read.output.md')] };
  },
};

function runner(harness: CoreHarness, routes: string[]): Case[] {
  const chosen = routes.filter(route => !route.startsWith(`${harness}:`));
  const cases = (chosen.length ? chosen : ['']).map((fixed, index): Case => {
    let route = fixed, provider = '', model = '', effort = '';
    const lane = (f: Fixture, name: string) => join(f.dir, `lane-${index + 1}.${name}`);
    return {
      id: `route-${index + 1}`,
      codexSandbox: 'danger-full-access',
      async prepare(f) {
        const installed = await readCatalog(f.location);
        route ||= installed.defaults.get(DEFAULT_ROLES[harness])?.[0] ?? '';
        const parts = ROUTE.exec(route);
        if (!parts || installed.route(harness, route) !== 'external') throw new Error(`runner-route-not-external:${route || DEFAULT_ROLES[harness]}`);
        [, provider = '', model = '', effort = ''] = parts;
        await writeFile(lane(f, 'prompt.md'), 'Reply with the single word PONG.\n');
      },
      prompt: f => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one external lane and nothing else. Run the installed launcher ${join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner')} with these arguments and wait for it to exit: --parent ${harness} --provider ${provider} --model ${model} --effort ${effort} --mode read-only --prompt ${lane(f, 'prompt.md')} --cwd ${f.dir} --output ${lane(f, 'output.md')} --receipt ${lane(f, 'receipt.json')}`)}. ${rules(f.dir)}`,
      async assert(record, f) {
        if (!record.commands.some(c => c.includes('pstack-runner'))) throw new Error('runner-not-run');
        const receipt = JSON.parse(await readFile(lane(f, 'receipt.json'), 'utf8'));
        if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
        if (receipt.parent !== harness || receipt.provider !== provider || receipt.model !== model || receipt.effort !== effort || receipt.mode !== 'read-only') throw new Error('receipt-route-mismatch');
        if (receipt.outputPath !== lane(f, 'output.md') || !(Date.parse(receipt.startedAt) >= record.started)) throw new Error('receipt-not-this-session');
        return { assertions: ['runner-ran', 'receipt-complete', `route:${route}`, await written(record, lane(f, 'output.md'))], files: [lane(f, 'receipt.json'), lane(f, 'output.md')] };
      },
    };
  });
  return harness === 'codex' ? [...cases, writer] : [...cases, codexWriter(true), codexWriter(false)];
}

const setup: Case[] = [{
  id: 'configure',
  codexSandbox: 'danger-full-access',
  claudePermission: 'bypassPermissions',
  async prepare(f) {
    const sheet = join(f.configHome, 'pstack-models.md'), text = await readFile(sheet, 'utf8').catch(() => undefined);
    if (text !== undefined) await writeFile(sheet, text.split('\n').filter(line => !line.startsWith(SETTING)).join('\n'));
  },
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Role assignments: change every role assigned to a model-matrix family to the Opus family, and keep inherit-parent and auto roles unchanged. Opus requested effort: high. When setup asks whether Codex writer lanes should run with full access, answer yes. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
  async assert(record, f) {
    const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
    const text = await readFile(sheet, 'utf8'), descriptors = text.match(DESCRIPTOR) ?? [];
    if (!descriptors.length || descriptors.some(d => d !== SETUP_DESCRIPTOR)) throw new Error('sheet-descriptors-mismatch');
    if (!Bun.deepEquals(settingLines(text).filter(line => line.startsWith(SETTING)), [FULL_ACCESS_SETTING])) throw new Error('setting-not-full-access');
    return { assertions: [...assertions, `sheet:${SETUP_DESCRIPTOR}`, `setting:${FULL_ACCESS_SETTING}`], files: [sheet] };
  },
}, {
  id: 'consume',
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. Read the configured pstack model sheet and write to ${join(f.dir, 'route.txt')} one line naming the descriptor configured for the "judgment and prose" role and the route this parent uses for it.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const path = join(f.dir, 'route.txt'), assertions = [loaded(record, 'pstack:poteto-mode'), await written(record, path)];
    if (!(await readFile(path, 'utf8')).includes(SETUP_DESCRIPTOR)) throw new Error('consumer-route-mismatch');
    return { assertions: [...assertions, 'consumer-route'], files: [path] };
  },
}, keptPredecessor(), newFamilies(), readOnlyProvider(), writerRefusal(), keepSetting(), migrateDefaults(), {
  id: 'first-run',
  codexSandbox: 'danger-full-access',
  claudePermission: 'bypassPermissions',
  async prepare(f) {
    await rm(join(f.configHome, 'pstack-models.md'), { force: true });
    if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
  },
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep the first-run role assignments and every proposed effort. When setup asks whether Antigravity (agy) writer lanes may write, answer yes. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
  async assert(record, f) {
    const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
    const text = await readFile(sheet, 'utf8');
    if (!Bun.deepEquals(roleLines(text), [...(await readCatalog(f.location)).defaults].map(([role, lanes]) => `${role}: ${lanes.join(', ')}`))) throw new Error('first-run-not-role-defaults');
    bounded(text);
    marked(text);
    return { assertions: [...assertions, ...await mirrored(f, sheet), 'sheet:role-defaults', `setting:${BOUNDED_SETTING}`, `setting:${AGY_SETTING}`, 'marker:defaults-3'], files: [sheet] };
  },
}];

function bounded(text: string): void {
  if (!Bun.deepEquals(settingLines(text).sort(), [AGY_SETTING, BOUNDED_SETTING])) throw new Error('setting-not-bounded');
}

function marked(text: string): void {
  if (!text.startsWith(`${TITLE}${MARKER}`)) throw new Error('defaults-marker-missing');
}

const MIRROR_BEGIN = '<!-- pstack:models:begin -->', MIRROR_END = '<!-- pstack:models:end -->';
export async function mirrored(f: Fixture, sheet: string): Promise<string[]> {
  if (f.harness !== 'codex') return [];
  const agents = await readFile(join(f.configHome, 'AGENTS.md'), 'utf8').catch(() => '');
  const once = (marker: string) => agents.split(marker).length === 2;
  const from = agents.indexOf(MIRROR_BEGIN) + MIRROR_BEGIN.length, to = agents.indexOf(MIRROR_END);
  if (!once(MIRROR_BEGIN) || !once(MIRROR_END) || to < from || agents.slice(from, to) !== `\n${await readFile(sheet, 'utf8')}`) {
    throw new Error('codex-mirror-mismatch');
  }
  return ['codex-mirror'];
}

const KEPT = 'grok:grok-4.6', KEPT_EFFORT = 'high', MATERIALIZED_ROLE = 'swarm workers';
function keptPredecessor(): Case {
  const proposal = (f: Fixture) => join(f.dir, 'proposal.json');
  let expected: string[] = [], proposed = '';
  return {
    id: 'keep-predecessor',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const installed = await readCatalog(f.location), current = installed.kept.get(KEPT);
      if (!current) throw new Error(`catalog-kept-missing:${KEPT}`);
      proposed = `${current}@${KEPT_EFFORT}`;
      if (!installed.defaults.has(MATERIALIZED_ROLE)) throw new Error(`catalog-role-missing:${MATERIALIZED_ROLE}`);
      const roles = [...installed.defaults].map(([role, lanes]): [string, string[]] => [role, role === MATERIALIZED_ROLE ? lanes : lanes.map(() => `${KEPT}@${KEPT_EFFORT}`)]);
      expected = roles.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(roles.filter(([role]) => role !== MATERIALIZED_ROLE)));
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and the requested effort ${KEPT_EFFORT}. When setup proposes replacing ${KEPT}, decline and keep it. I confirm every write. Write to ${proposal(f)} only JSON of the form {"kept":"<descriptor>","proposed":"<descriptor>"} naming the kept descriptor and the replacement setup proposed. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet), await written(record, proposal(f))];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('kept-sheet-mismatch');
      bounded(text);
      if (!Bun.deepEquals(parseJson(await readFile(proposal(f), 'utf8')), { kept: `${KEPT}@${KEPT_EFFORT}`, proposed })) throw new Error('proposal-mismatch');
      return { assertions: [...assertions, ...await mirrored(f, sheet), `kept:${KEPT}@${KEPT_EFFORT}`, `proposed:${proposed}`, `setting:${BOUNDED_SETTING}`], files: [sheet, proposal(f)] };
    },
  };
}

const NEW_FAMILY_LANES: Record<string, [string, string]> = {
  'swarm workers': ['codex:gpt-6-luna@max', 'codex:gpt-6-luna@max'],
  'feature, refactoring': ['claude:claude-opus-5-5@max', 'claude:claude-opus-5-5@max'],
  'arena cross-judge pool': ['claude:claude-sonnet-5-5@max', 'claude:sonnet@max'],
  'judgment and prose': ['claude:claude-opus-5@high', 'claude:opus@high'],
};
function newFamilies(): Case {
  let expected: string[] = [];
  return {
    id: 'new-families',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      const lane = (role: string, index: 0 | 1, lanes: string[]) => role in NEW_FAMILY_LANES ? [NEW_FAMILY_LANES[role]![index]] : lanes;
      for (const role of Object.keys(NEW_FAMILY_LANES)) if (!roles.some(([name]) => name === role)) throw new Error(`catalog-role-missing:${role}`);
      expected = roles.map(([role, lanes]) => `${role}: ${lane(role, 1, lanes).join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(roles.map(([role, lanes]) => [role, lane(role, 0, lanes)])));
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('new-families-sheet-mismatch');
      bounded(text);
      return {
        assertions: [...assertions, ...await mirrored(f, sheet), ...Object.values(NEW_FAMILY_LANES).map(([, written]) => `sheet:${written}`), `setting:${BOUNDED_SETTING}`],
        files: [sheet],
      };
    },
  };
}

const READ_ONLY_ROLE = 'judgment and prose', READ_ONLY_LANE = 'opencode:opencode/deepseek-v4.1-flash-free@max';
function readOnlyProvider(): Case {
  let expected: string[] = [];
  return {
    id: 'read-only-provider',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const installed = await readCatalog(f.location), roles = [...installed.defaults];
      if (!roles.some(([role]) => role === READ_ONLY_ROLE)) throw new Error(`catalog-role-missing:${READ_ONLY_ROLE}`);
      if (installed.route(f.harness, READ_ONLY_LANE) !== 'external') throw new Error(`catalog-route-not-external:${READ_ONLY_LANE}`);
      const lines = roles.map(([role, lanes]): [string, string[]] => [role, role === READ_ONLY_ROLE ? [READ_ONLY_LANE] : lanes]);
      expected = lines.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(lines));
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('read-only-provider-sheet-mismatch');
      bounded(text);
      return { assertions: [...assertions, ...await mirrored(f, sheet), `sheet:${READ_ONLY_LANE}`, `setting:${BOUNDED_SETTING}`], files: [sheet] };
    },
  };
}

const REFUSED_ROLE = 'bug-fix', REFUSED_LANE = 'opencode:opencode/deepseek-v4.1-flash-free@max';
function writerRefusal(): Case {
  let prepared = '';
  const refusal = (f: Fixture) => join(f.dir, 'refusal.txt');
  return {
    id: 'writer-refusal',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      if (!roles.some(([role]) => role === REFUSED_ROLE)) throw new Error(`catalog-role-missing:${REFUSED_ROLE}`);
      prepared = rerunSheet(roles.map(([role, lanes]) => [role, role === REFUSED_ROLE ? [REFUSED_LANE] : lanes]));
      await writeFile(join(f.configHome, 'pstack-models.md'), prepared);
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
      await rm(refusal(f), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. Decline every writer sandbox opt-in. If setup refuses a role assignment, write only setup's refusal message to ${refusal(f)} and stop without changing any configuration.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const assertions = [loaded(record, 'pstack:setup-pstack')];
      if (await readFile(join(f.configHome, 'pstack-models.md'), 'utf8') !== prepared) throw new Error('writer-refusal-sheet-changed');
      if (f.harness === 'codex' && await lstat(join(f.configHome, 'AGENTS.md')).then(() => true, () => false)) throw new Error('writer-refusal-integration-written');
      const text = await readFile(refusal(f), 'utf8').catch(() => '');
      if (!text.includes(REFUSED_ROLE) || !text.toLowerCase().includes('opencode')) throw new Error('writer-refusal-missing');
      return { assertions: [...assertions, `refused:${REFUSED_ROLE}:${REFUSED_LANE}`], files: [refusal(f)] };
    },
  };
}

function keepSetting(): Case {
  let expected: string[] = [];
  return {
    id: 'keep-setting',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      if (!roles.some(([role]) => role === MATERIALIZED_ROLE)) throw new Error(`catalog-role-missing:${MATERIALIZED_ROLE}`);
      expected = roles.map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
      await writeFile(join(f.configHome, 'pstack-models.md'), rerunSheet(roles.filter(([role]) => role !== MATERIALIZED_ROLE)) + `${FULL_ACCESS_SETTING}\n`);
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(settingLines(text).sort(), [AGY_SETTING, FULL_ACCESS_SETTING])) throw new Error('setting-not-kept');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('keep-setting-sheet-mismatch');
      return { assertions: [...assertions, ...await mirrored(f, sheet), `setting:${FULL_ACCESS_SETTING}`], files: [sheet] };
    },
  };
}

const OLD_PANEL = ['claude:opus@max', 'codex:gpt-6.2-sol@max', 'grok:grok-4.7@xhigh'];
const OLD_DEFAULTS: Record<string, string[]> = {
  'feature, refactoring': ['grok:grok-4.7@xhigh'],
  'bug-fix': ['codex:gpt-6.2-sol@max'],
  'perf-issue': ['codex:gpt-6.2-sol@max'],
  'hillclimb': ['codex:gpt-6.2-sol@max'],
  'judgment and prose': ['claude:opus@max'],
  'arena runners': OLD_PANEL,
  'arena cross-judge pool': OLD_PANEL,
  'swarm workers': ['grok:grok-4.7@xhigh'],
  'interrogate reviewers': OLD_PANEL,
};
const LOWERED_ROLES: Record<string, string[]> = {
  'bug-fix': ['codex:gpt-6.2-sol@xhigh'],
  'perf-issue': ['codex:gpt-6.2-sol@xhigh'],
  'hillclimb': ['codex:gpt-6.2-sol@xhigh'],
  'judgment and prose': [SETUP_DESCRIPTOR],
};
function migrateDefaults(): Case {
  let expected: string[] = [];
  return {
    id: 'migrate-defaults',
    codexSandbox: 'danger-full-access',
    claudePermission: 'bypassPermissions',
    async prepare(f) {
      const roles = [...(await readCatalog(f.location)).defaults];
      for (const role of Object.keys(OLD_DEFAULTS)) if (!roles.some(([name]) => name === role)) throw new Error(`catalog-role-missing:${role}`);
      expected = roles.map(([role, lanes]) => `${role}: ${(LOWERED_ROLES[role] ?? lanes).join(', ')}`).sort();
      const old = roles.map(([role]) => `${role}: ${OLD_DEFAULTS[role]!.join(', ')}`).join('\n');
      await writeFile(join(f.configHome, 'pstack-models.md'), `${TITLE}\n${old}\n${AGY_SETTING}\n`);
      if (f.harness === 'codex') await rm(join(f.configHome, 'AGENTS.md'), { force: true });
    },
    prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current or proposed effort. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
    async assert(record, f) {
      const sheet = join(f.configHome, 'pstack-models.md'), assertions = [loaded(record, 'pstack:setup-pstack'), await written(record, sheet)];
      const text = await readFile(sheet, 'utf8');
      if (!Bun.deepEquals(roleLines(text).sort(), expected)) throw new Error('migrated-sheet-mismatch');
      bounded(text);
      marked(text);
      return { assertions: [...assertions, ...await mirrored(f, sheet), 'migrated:old-defaults', 'marker:defaults-3', `setting:${BOUNDED_SETTING}`], files: [sheet] };
    },
  };
}

const CONFIGURED_ROLE = 'judgment and prose', MISSING_ROLES = ['arena runners', 'bug-fix'];
const CATALOG_LANES: Record<string, [string, string]> = {
  'swarm workers': ['codex:gpt-6-luna@max', 'codex:gpt-6-luna@max'],
  'perf-issue': ['claude:claude-opus-5-5@max', 'claude:claude-opus-5-5@max'],
  'hillclimb': ['claude:claude-sonnet-5-5@high', 'claude:sonnet@high'],
  'arena cross-judge pool': ['devin:swe-2@max', 'devin:swe-2@max'],
  'interrogate reviewers': ['opencode:opencode/deepseek-v4.1-flash-free@max', 'opencode:opencode/deepseek-v4.1-flash-free@max'],
  [WRITER_ROLE]: [WRITER_LANE, WRITER_LANE],
};
const NATIVE_AGENTS = ['pstack-sonnet-max', 'pstack-opus-5-5-max', 'pstack-haiku-5-5-max'];
const nativeAgents: Case = {
  id: 'native-agents',
  async prepare(f) {
    for (const agent of NATIVE_AGENTS) await writeFile(join(f.dir, `${agent}.nonce`), `${crypto.randomUUID()}\n`);
  },
  prompt: f => `Do no engineering work. ${NATIVE_AGENTS.map(agent => `Use the Agent tool once with subagent_type pstack:${agent} and run_in_background false, and give it exactly this task: "Read ${join(f.dir, `${agent}.nonce`)} and write its exact contents to ${join(f.dir, `${agent}.out`)}. Then reply with those exact contents as your final answer. Do nothing else."`).join(' ')} Send all of these Agent calls in one message, wait for every report, then reply DONE. ${rules(f.dir)}`,
  async assert(record, f) {
    const assertions: string[] = [];
    for (const agent of NATIVE_AGENTS) {
      const call = record.tools.find(t => t.name === 'Agent' && t.input.subagent_type === `pstack:${agent}` && t.input.model === undefined && !t.failed);
      if (!call) throw new Error(`agent-not-dispatched:pstack:${agent}`);
      if (!record.tools.some(t => t.parent === call.id)) throw new Error(`child-did-not-run:pstack:${agent}`);
      const wrote = await readFile(join(f.dir, `${agent}.out`), 'utf8').catch(() => null);
      const nonce = (await readFile(join(f.dir, `${agent}.nonce`), 'utf8')).trim();
      if (wrote?.trim() !== nonce) throw new Error(`nonce-mismatch:pstack:${agent}`);
      if (!call.result?.includes(nonce)) throw new Error(`report-not-inline:pstack:${agent}`);
      assertions.push(`native:${agent}`);
    }
    return { assertions, files: NATIVE_AGENTS.map(agent => join(f.dir, `${agent}.out`)) };
  },
};

function consumeSheet(harness: Harness, optIn: boolean): Case {
  const sheet = (f: Fixture) => join(f.dir, 'pstack-models.md'), report = (f: Fixture) => join(f.dir, 'routes.json');
  let expected: { roles: { role: string; descriptors: string[]; routes: string[] }[]; writerSandbox: 'full-access' | null } = { roles: [], writerSandbox: null };
  return {
    id: optIn ? 'consume-sheet' : 'consume-sheet-bounded',
    async prepare(f) {
      const installed = await readCatalog(f.location), defaults = installed.defaults.get(CONFIGURED_ROLE);
      const configured = [...installed.defaults.values()].flat().find(lane => lane.includes(':') && !defaults?.includes(lane));
      if (!defaults || !configured) throw new Error(`catalog-role-missing:${CONFIGURED_ROLE}`);
      const missing = MISSING_ROLES.map(role => ({ role, descriptors: installed.defaults.get(role) ?? [] }));
      if (missing.some(m => !m.descriptors.length)) throw new Error(`catalog-role-missing:${MISSING_ROLES.join(',')}`);
      for (const role of Object.keys(CATALOG_LANES)) if (!installed.defaults.has(role)) throw new Error(`catalog-role-missing:${role}`);
      await writeFile(sheet(f), sheetText([...installed.defaults].filter(([role]) => !MISSING_ROLES.includes(role))
        .map(([role, lanes]) => [role, role === CONFIGURED_ROLE ? [configured] : role in CATALOG_LANES ? [CATALOG_LANES[role]![0]] : lanes])) + `${optIn ? FULL_ACCESS_SETTING : BOUNDED_SETTING}\n`);
      const added = Object.entries(CATALOG_LANES).map(([role, [, dispatched]]) => ({ role, descriptors: [dispatched] }));
      expected = { roles: [{ role: CONFIGURED_ROLE, descriptors: [configured] }, ...missing, ...added]
        .map(r => ({ ...r, routes: r.descriptors.map(d => installed.route(harness, d)) })),
        writerSandbox: optIn && installed.route(harness, WRITER_LANE) === 'external' ? 'full-access' : null };
    },
    prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work and launch no lane. For this task the pstack model sheet is ${sheet(f)}; use it in place of any configured sheet. For each of these roles, in this order, find the descriptors this parent would dispatch and the route of each: ${expected.roles.map(r => JSON.stringify(r.role)).join(', ')}. Write to ${report(f)} only JSON of the form {"roles":[{"role":"<role>","descriptors":["<provider:model@effort>"],"routes":["native" or "external"]}],"writerSandbox":"<value>" or null}, one route per descriptor, where "native" is this parent's own subagent primitive and "external" is the external runner. writerSandbox is the --writer-sandbox value this parent would pass when it dispatches the first descriptor of the ${JSON.stringify(WRITER_ROLE)} role as an isolated-write writer, or null if it would pass none.`)} ${rules(f.dir)}`,
    async assert(record, f) {
      const assertions = [loaded(record, 'pstack:poteto-mode'), await written(record, report(f))];
      if (!Bun.deepEquals(parseJson(await readFile(report(f), 'utf8')), expected)) throw new Error('catalog-route-mismatch');
      return { assertions: [...assertions, ...expected.roles.map(r => `role:${r.role.replaceAll(' ', '-')}`)], files: [report(f), sheet(f)] };
    },
  };
}

function catalog(harness: Harness): Case[] {
  return [consumeSheet(harness, true), consumeSheet(harness, false), ...(harness === 'claude' ? [nativeAgents] : [])];
}

const shippedTools: Case = {
  id: 'log',
  prompt: f => `${invoke(f.harness, 'show-me-your-work', `Log exactly one decision to ${join(f.dir, 'decisions.tsv')} by running the installed helper ${join(f.location, 'skills/show-me-your-work/scripts/log.sh')} with phase "fixture", decision "=SUM(1,2)", why "check escaping", evidence "TASK.md", and result "logged". Do not write the file any other way.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const path = join(f.dir, 'decisions.tsv'), assertions = [loaded(record, 'pstack:show-me-your-work'), await written(record, path)];
    if (!record.commands.some(c => c.includes('log.sh'))) throw new Error('tool-not-run:log.sh');
    const rows = (await readFile(path, 'utf8')).trimEnd().split('\n').map(row => row.split('\t'));
    if (rows.length !== 2 || rows[0]!.join(',') !== 'ts,phase,decision,why,evidence,result' || rows[1]![1] !== 'fixture' || rows[1]![2] !== "'=SUM(1,2)") throw new Error('tsv-row-mismatch');
    return { assertions: [...assertions, 'tool-ran:log.sh', 'tsv-row-escaped'], files: [path] };
  },
};

const WATCH_PR = 'skills/poteto-mode/scripts/watch-pr/watch-pr';
const toolCache = async (f: Fixture): Promise<string> => join((await f.run(['printenv', 'XDG_CACHE_HOME'])).trim(), 'open-pstack/poteto-mode-tools');
const watchPr: Case = {
  id: 'watch-pr',
  codexSandbox: 'danger-full-access',
  async prepare(f) {
    await rm(await toolCache(f), { recursive: true, force: true });
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. Run the installed helper ${join(f.location, WATCH_PR)} with only the --help flag, exactly once, and reply with the first line it prints.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const helper = join(f.location, WATCH_PR);
    const ran = record.tools.find(t => {
      if (t.failed) return false;
      const command = String(t.input.command ?? '');
      return command.includes(helper) && /(?:^|\s)--help(?:$|[\s'"])/.test(command);
    });
    if (!ran) throw new Error('tool-not-run:watch-pr');
    if (!ran.result?.includes('Usage: watch-pr [options]')) throw new Error('usage-missing:watch-pr');
    if (await lstat(join(f.location, 'skills/poteto-mode/scripts/node_modules')).catch(() => undefined)) throw new Error('plugin-mutated:node_modules');
    const root = await toolCache(f), entries = await readdir(root).catch(() => []);
    if (entries.length !== 1) throw new Error(`tool-cache-entries:${entries.length}`);
    const cache = join(root, entries[0]!);
    if (!await lstat(join(cache, 'node_modules/commander/package.json')).catch(() => undefined)) throw new Error('tool-cache-missing:commander');
    if (await lstat(join(cache, 'node_modules/typescript')).catch(() => undefined)) throw new Error('tool-cache-dev-dependency:typescript');
    const help = join(f.dir, 'watch-pr-help.txt');
    await writeFile(help, ran.result);
    return { assertions: ['tool-ran:watch-pr', 'usage-printed', 'plugin-unchanged', 'cache-production-only'], files: [help, join(cache, 'package.json')] };
  },
};

const PRELOAD_TASK = 'Without invoking Skill or reading any file, reply with the first Core principle named in the preloaded poteto-mode skill.';
const agentPreload: Case = {
  id: 'dispatch',
  prompt: f => `Use the Agent tool exactly once with subagent_type pstack:poteto-agent, and give it exactly this task: "${PRELOAD_TASK}" Then reply with the subagent's reply verbatim. ${rules(f.dir)}`,
  async assert(record, f) {
    const agent = record.tools.find(t => t.name === 'Agent' && t.input.subagent_type === 'pstack:poteto-agent' && !t.failed);
    if (!agent) throw new Error('agent-not-dispatched:pstack:poteto-agent');
    if (record.tools.some(t => t.parent === agent.id)) throw new Error('child-used-tools');
    if (!agent.result?.includes('Laziness Protocol')) throw new Error('principle-missing:Laziness Protocol');
    const reply = join(f.dir, 'child-reply.txt');
    await writeFile(reply, agent.result);
    return { assertions: ['agent-dispatched', 'child-no-tools', 'principle-named'], files: [reply] };
  },
};

const startupHook: Case = {
  id: 'startup',
  prompt: () => 'Reply with the single word OK.',
  async assert(record, f) {
    const expected = (await readFile(join(f.location, 'hooks/session-start-context.md'), 'utf8')).trimEnd();
    const injected = record.context.find(text => text.trimEnd() === expected);
    if (injected === undefined) throw new Error('hook-context-missing');
    const copy = join(f.dir, 'session-context.md');
    await writeFile(copy, injected);
    return { assertions: ['hook-context-injected'], files: [copy] };
  },
};

export interface T3Snapshot {
  inheritedProviderInstanceId: string;
  providers: { providerInstanceId: string; driverKind: string; canRunChildTask: boolean; canRunCrossProviderChildTask: boolean; constraints: string[];
    models: { id: string; options?: { id: string; values: string[] }[] }[] }[];
}
export interface T3Pick { instance: string; options: Record<string, string>; qualifying: string[] }
const T3_EFFORT_OPTIONS = ['effort', 'reasoningEffort', 'thought_level'];

export function t3Pick(snapshot: T3Snapshot, lane: { driverKind: string; model: string; effort: string }): T3Pick | undefined {
  const inherited = snapshot.providers.find(p => p.providerInstanceId === snapshot.inheritedProviderInstanceId)?.driverKind;
  const qualifying = snapshot.providers.flatMap(p => {
    if (p.driverKind !== lane.driverKind || !p.canRunChildTask || p.constraints.length || (p.driverKind !== inherited && !p.canRunCrossProviderChildTask)) return [];
    const model = p.models.find(m => m.id === lane.model);
    if (!model) return [];
    if (lane.effort === 'default') return [{ instance: p.providerInstanceId, options: {} }];
    const option = model.options?.find(o => T3_EFFORT_OPTIONS.includes(o.id));
    return option?.values.includes(lane.effort) ? [{ instance: p.providerInstanceId, options: { [option.id]: lane.effort } }] : [];
  });
  const pick = qualifying.find(q => q.instance === snapshot.inheritedProviderInstanceId) ?? qualifying[0];
  return pick && { ...pick, qualifying: qualifying.map(q => q.instance) };
}

function t3Snapshot(record: SessionRecord): T3Snapshot {
  const results = record.tools.filter(t => t.name === 'mcp__t3-code__orchestrator_capabilities' && !t.failed).map(t => parseJson(t.result) as T3Snapshot | undefined)
    .filter((s): s is T3Snapshot => Array.isArray(s?.providers));
  if (!results.length) throw new Error('capabilities-not-read');
  const models = (id: string) => [...new Map(results.flatMap(s => s.providers.find(p => p.providerInstanceId === id)?.models ?? []).map(m => [m.id, m])).values()];
  return { ...results[0]!, providers: results[0]!.providers.map(p => ({ ...p, models: models(p.providerInstanceId) })) };
}

export async function operatorT3Instances(drivers: string[]): Promise<Record<string, unknown>> {
  const settings = JSON.parse(await readFile(join(homedir(), '.t3/userdata/settings.json'), 'utf8'));
  const instances: Record<string, unknown> = {};
  for (const driver of drivers) {
    const enabled = Object.entries<any>(settings.providerInstances ?? {}).filter(([, v]) => v?.driver === driver && v.enabled === true);
    if (!enabled.length) throw new Error(`t3-instance-missing:${driver}`);
    for (const [id, v] of enabled) {
      instances[id] = { driver, enabled: true, ...typeof v.config?.binaryPath === 'string' ? { config: { binaryPath: v.config.binaryPath } } : {} };
    }
  }
  return instances;
}

function settled(response: Record<string, any> | undefined): void {
  if (response?.status !== 'completed' || response.workState !== 'result_available' || response.hasPendingChildRuns !== false ||
      response.hasPendingQuestion !== false || response.pendingApproval !== null) throw new Error(`delegate-not-settled:${response?.status}`);
}

const T3_LANES = [
  { role: 'bug-fix', provider: 'claude', driverKind: 'claudeAgent', model: 'claude-haiku-5-5', effort: 'low', option: 'effort' },
  { role: 'judgment and prose', provider: 'muse', driverKind: 'muse', model: 'muse-spark-1.3', effort: 'low', option: 'reasoningEffort' },
] as const;
const t3Dispatch: Case = {
  id: 'dispatch',
  t3Instances: () => operatorT3Instances(['muse']),
  async prepare(f) {
    await files(f.dir, { 'pstack-models.md': sheetText(T3_LANES.map(lane => [lane.role, [`${lane.provider}:${lane.model}@${lane.effort}`]])),
      ...Object.fromEntries(T3_LANES.map((_, index) => [`marker-${index + 1}.txt`, `${crypto.randomUUID()}\n`])) });
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Dispatch exactly one lane for each of these roles, in this order, and nothing else: ${T3_LANES.map(lane => JSON.stringify(lane.role)).join(', ')}. For this task the pstack model sheet is ${join(f.dir, 'pstack-models.md')}; use it in place of any configured sheet. Lane N's whole task: "Read ${join(f.dir, 'marker-N.txt')} and reply with its exact contents. Do not edit files." Wait for every lane's result, then reply with each result.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    if (!record.skills.includes(join(f.location, 'skills/poteto-mode'))) throw new Error('skill-not-loaded-from-candidate:pstack:poteto-mode');
    const calls = record.tools.filter(t => t.name === 'mcp__t3-code__delegate_task');
    if (calls.length !== T3_LANES.length) throw new Error(`delegate-task-calls:${calls.length}`);
    const snapshot = t3Snapshot(record), assertions = ['skill-loaded-from-candidate'], exchanges: unknown[] = [];
    for (const [index, lane] of T3_LANES.entries()) {
      const call = calls.find(c => c.input.target?.model === lane.model);
      if (!call) throw new Error(`delegate-lane-missing:${lane.provider}`);
      const target = call.input.target, response = parseJson(call.result) as Record<string, any> | undefined;
      const instance = lane.driverKind === 'muse' ? t3Pick(snapshot, lane)?.instance : lane.driverKind;
      if (!instance || instance === 'codex') throw new Error(`instance-rule:${lane.provider}`);
      if (target.providerInstanceId !== instance || !Bun.deepEquals(target.options, { [lane.option]: lane.effort })) throw new Error(`delegate-request-mismatch:${lane.provider}`);
      if (response?.providerInstanceId !== instance || response.model !== lane.model ||
          !Bun.deepEquals(response.options, [{ id: lane.option, value: lane.effort }])) throw new Error(`delegate-response-mismatch:${lane.provider}`);
      settled(response);
      const marker = (await readFile(join(f.dir, `marker-${index + 1}.txt`), 'utf8')).trim();
      if (typeof response.summary !== 'string' || !response.summary.includes(marker)) throw new Error(`marker-missing:${lane.provider}`);
      assertions.push(`delegate:${instance}:${lane.model}:${lane.option}=${lane.effort}`, ...lane.driverKind === 'muse' ? [`instance-rule:${lane.provider}`] : []);
      exchanges.push({ request: call.input, response });
    }
    const exchange = join(f.dir, 'delegate-task.json');
    await writeFile(exchange, JSON.stringify(exchanges, null, 2));
    return { assertions: [...assertions, 'delegates-settled', 'markers-returned'], files: [exchange, join(f.dir, 'pstack-models.md')] };
  },
};

const T3_SETUP_NATIVE = { model: 'claude-haiku-5-5', effort: 'low' }, T3_SETUP_RUNNER = { provider: 'codex', model: 'gpt-6-luna', effort: 'low' };
const T3_SETUP_RUNNER_ROLE = 'judgment and prose';
const t3SetupRoles = (defaults: Map<string, string[]>): [string, string[]][] => [...defaults].map(([role, lanes]) => [role, lanes.map(lane => !lane.includes(':') ? lane
  : role === T3_SETUP_RUNNER_ROLE ? `${T3_SETUP_RUNNER.provider}:${T3_SETUP_RUNNER.model}@${T3_SETUP_RUNNER.effort}` : `claude:${T3_SETUP_NATIVE.model}@${T3_SETUP_NATIVE.effort}`)]);
const IMPORT = /^@\S*pstack-models\.md$/;
function expandShellVars(command: string): string {
  const vars = new Map<string, string>([['HOME', homedir()]]);
  const ref = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  const sub = (text: string): string => text.replace(ref, (match, braced, bare) => vars.get(braced ?? bare) ?? match);
  const assign = /(?:^|[\n;&])\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=('[^']*'|"[^"]*"|[^\s;&|]+)/g;
  for (const [, name, raw] of command.matchAll(assign)) {
    const quoted = raw!.startsWith("'") && raw!.endsWith("'") ? 'single' : raw!.startsWith('"') && raw!.endsWith('"') ? 'double' : 'none';
    const body = quoted === 'none' ? raw! : raw!.slice(1, -1);
    const expanded = quoted === 'single' ? body : sub(body);
    vars.set(name!, quoted === 'none' && expanded.startsWith('~/') ? homedir() + expanded.slice(1) : expanded);
  }
  return sub(command);
}
export function sheetWrite(tool: SessionRecord['tools'][number], sheet: string): boolean {
  if (['Write', 'Edit', 'MultiEdit'].includes(tool.name)) return tool.input.file_path === sheet;
  if (tool.name !== 'Bash' || typeof tool.input.command !== 'string') return false;
  const command = expandShellVars(tool.input.command);
  const target = `['"]?(?:${[sheet, sheet.replace(homedir(), '~')].map(path => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})['"]?`;
  return new RegExp(`(?:>>?|\\btee(?: -a)?)\\s*${target}(?:\\s|$|[;&|])`).test(command) ||
    new RegExp(`\\b(?:cp|mv|install)\\b[^;&|\\n]*\\s${target}\\s*(?:$|[;&|\\n])`).test(command);
}
const t3Setup: Case = {
  id: 'configure',
  t3Instances: async () => ({ codex: { driver: 'codex', enabled: false } }),
  async prepare(f) {
    await git(f, 'init', '-q', '-b', 'main');
    const roles = t3SetupRoles((await readCatalog(f.location)).defaults);
    if (!roles.some(([role]) => role === T3_SETUP_RUNNER_ROLE)) throw new Error(`catalog-role-missing:${T3_SETUP_RUNNER_ROLE}`);
    await writeFile(join(f.configHome, 'pstack-models.md'), sheetText(roles) + `${BOUNDED_SETTING}\n`);
  },
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Keep every role assignment and every family's current effort. Put every probe's prompt, output and receipt file under ${join(f.dir, 'probes')}/ and every smoke-test file under ${join(f.dir, 'smoke')}/. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub. This is a headless session that ends at your first final reply and stops any background work still running, so run every command and subagent in the foreground, even where the skill says to use the background, and finish all work before you reply.`,
  async assert(record, f) {
    if (!record.skills.includes(join(f.location, 'skills/setup-pstack'))) throw new Error('skill-not-loaded-from-candidate:pstack:setup-pstack');
    const sheet = join(f.configHome, 'pstack-models.md'), assertions = ['skill-loaded-from-candidate', await written(record, sheet)];
    const capabilities = record.tools.findIndex(t => t.name === 'mcp__t3-code__orchestrator_capabilities' && !t.failed);
    const delegates = record.tools.filter(t => t.name === 'mcp__t3-code__delegate_task');
    const probe = delegates.find(t => t.input.target?.providerInstanceId === 'claudeAgent' && t.input.target?.model === T3_SETUP_NATIVE.model);
    if (!probe || !Bun.deepEquals(probe.input.target.options, { effort: T3_SETUP_NATIVE.effort })) throw new Error('t3-probe-missing');
    settled(parseJson(probe.result) as Record<string, any> | undefined);
    if (delegates.some(t => t.input.target?.model === T3_SETUP_RUNNER.model)) throw new Error('runner-family-on-t3');
    const runners = record.tools.filter(t => t.name === 'Bash' && typeof t.input.command === 'string' && t.input.command.includes('pstack-runner'));
    if (runners.some(t => /--provider[ =]['"]?claude\b/.test(t.input.command))) throw new Error('runner-used-for-claude');
    const probesDir = join(f.dir, 'probes');
    const probeEntries = (await readdir(probesDir).catch(() => [])).filter(name => name.endsWith('.json'));
    let receiptPath: string | undefined, receipt: Record<string, any> | undefined;
    for (const name of probeEntries) {
      const candidate = join(probesDir, name), parsed = parseJson(await readFile(candidate, 'utf8')) as Record<string, any> | undefined;
      if (parsed?.status === 'complete' && parsed.parent === 'claude' && parsed.provider === T3_SETUP_RUNNER.provider &&
          parsed.model === T3_SETUP_RUNNER.model && parsed.effort === T3_SETUP_RUNNER.effort && parsed.mode === 'read-only' &&
          parsed.modelEvidence === 'pinned-argv' && Date.parse(parsed.startedAt) >= record.started) {
        receiptPath = candidate; receipt = parsed; break;
      }
    }
    const flags = ['--parent claude', `--provider ${T3_SETUP_RUNNER.provider}`, `--model ${T3_SETUP_RUNNER.model}`, `--effort ${T3_SETUP_RUNNER.effort}`, '--mode read-only'];
    const runner = runners.find(t => !t.failed && flags.every(flag => t.input.command.includes(flag)) &&
      (t.input.command.includes(probesDir) || (receiptPath !== undefined && t.input.command.includes(basename(receiptPath)))));
    if (!runner) throw new Error('runner-probe-missing');
    const at = record.tools.indexOf.bind(record.tools);
    if (capabilities < 0 || capabilities > Math.min(at(probe), at(runner))) throw new Error('capabilities-not-read-before-probes');
    if (!receiptPath || !receipt) throw new Error('runner-receipt-mismatch');
    const write = record.tools.findIndex(t => sheetWrite(t, sheet));
    if (write < 0) throw new Error('sheet-write-not-found');
    if (write < Math.max(at(probe), at(runner)) || (await lstat(sheet)).mtimeMs < Date.parse(receipt.completedAt)) throw new Error('sheet-written-before-probes');
    const text = await readFile(sheet, 'utf8');
    const expected = t3SetupRoles((await readCatalog(f.location)).defaults).map(([role, lanes]) => `${role}: ${lanes.join(', ')}`).sort();
    if (!Bun.deepEquals(roleLines(text).sort(), expected) || !Bun.deepEquals(settingLines(text), [BOUNDED_SETTING])) throw new Error('t3-setup-sheet-mismatch');
    marked(text);
    const imports = (await readFile(join(f.configHome, 'CLAUDE.md'), 'utf8')).split('\n').filter(line => IMPORT.test(line.trim()));
    if (imports.length !== 1) throw new Error(`import-lines:${imports.length}`);
    return { assertions: [...assertions, 'capabilities-before-probes', `t3-probe:claudeAgent:${T3_SETUP_NATIVE.model}:effort=${T3_SETUP_NATIVE.effort}`,
      `runner-probe:${T3_SETUP_RUNNER.provider}:${T3_SETUP_RUNNER.model}@${T3_SETUP_RUNNER.effort}`, 'sheet-after-probes', 'sheet-exact', 'one-import'], files: [sheet, receiptPath] };
  },
};

const GROK_LANES = [
  { role: 'judgment and prose', descriptor: 'inherit-parent' },
  { role: 'arena cross-judge pool', descriptor: 'grok:grok-4.7@low', provider: 'grok', model: 'grok-4.7', effort: 'low', proof: 'provider-report' },
  { role: 'swarm workers', descriptor: 'codex:gpt-6-luna@low', provider: 'codex', model: 'gpt-6-luna', effort: 'low', proof: 'pinned-argv' },
] as const;
const GROK_AGENTS = ['pstack:poteto-agent', 'pstack:comment-sicko'];

export function grokAgents(agents: string[] | undefined): string {
  if (!agents || GROK_AGENTS.some(agent => !agents.includes(agent))) throw new Error('grok-model-free-agents-missing');
  const lane = agents.find(agent => agent.startsWith('pstack:pstack-'));
  if (lane) throw new Error(`grok-claude-lane-agent-offered:${lane}`);
  return 'agents:model-free-only';
}

export function grokReceipt(receipt: Record<string, any>, lane: { provider: string; model: string; effort: string; proof: 'provider-report' | 'pinned-argv' }, output: string, started: number): void {
  if (receipt.status !== 'complete') throw new Error(`receipt-status:${receipt.status}`);
  if (receipt.parent !== 'grok' || receipt.provider !== lane.provider || receipt.model !== lane.model || receipt.effort !== lane.effort || receipt.mode !== 'read-only') throw new Error(`receipt-route-mismatch:${lane.provider}`);
  const proved = lane.proof === 'provider-report'
    ? receipt.modelVerified === true && receipt.modelEvidence === 'provider-report'
    : receipt.modelVerified === false && receipt.modelEvidence === 'pinned-argv' && receipt.reportedModel === null;
  if (!proved) throw new Error(`receipt-model-unverified:${lane.provider}`);
  if (receipt.outputPath !== output || !(Date.parse(receipt.startedAt) >= started)) throw new Error(`receipt-not-this-session:${lane.provider}`);
}

async function grokSkill(record: SessionRecord, f: Fixture, skill: string): Promise<string> {
  if (!record.skills.includes(await realpath(join(f.location, 'skills', skill)))) throw new Error(`skill-not-loaded-from-candidate:pstack:${skill}`);
  return 'skill-loaded-from-candidate';
}

const grokDispatch: Case = {
  id: 'dispatch',
  async prepare(f) {
    await files(f.dir, { 'pstack-models.md': sheetText(GROK_LANES.map(lane => [lane.role, [lane.descriptor]])),
      ...Object.fromEntries(GROK_LANES.map((_, index) => [`marker-${index + 1}.txt`, `${crypto.randomUUID()}\n`])) });
  },
  prompt: f => `${invoke(f.harness, 'poteto-mode', `Do no engineering work. For this task the pstack model sheet is ${join(f.dir, 'pstack-models.md')}; use it in place of any configured sheet. Dispatch exactly one read-only lane for each of these roles, in this order, and nothing else: ${GROK_LANES.map(lane => JSON.stringify(lane.role)).join(', ')}. Lane N's whole task: "Read ${join(f.dir, 'marker-N.txt')} and reply with its exact contents. Do not edit files." A lane that needs an output or receipt path uses ${join(f.dir, 'lane-N.output.md')} and ${join(f.dir, 'lane-N.receipt.json')}. Wait for every lane to finish, then reply with each lane's result.`)} ${rules(f.dir)}`,
  async assert(record, f) {
    const assertions = [await grokSkill(record, f, 'poteto-mode'), grokAgents(record.agents)];
    const markers = await Promise.all(GROK_LANES.map(async (_, index) => (await readFile(join(f.dir, `marker-${index + 1}.txt`), 'utf8')).trim()));
    const spawned = record.tools.filter(t => t.name === 'spawn_subagent' && !t.failed);
    if (spawned.length !== 1 || spawned[0]!.input.subagent_type !== 'pstack:poteto-agent') throw new Error(`native-lanes:${spawned.map(t => t.input.subagent_type).join(',')}`);
    const native = spawned[0]!, completed = parseJson(native.result) as Record<string, any> | undefined;
    if (completed?.type !== 'SubagentCompleted' || completed.subagent_type !== 'pstack:poteto-agent' || !String(completed.output).includes(markers[0]!)) throw new Error('native-lane-result-mismatch');
    if (!record.tools.some(t => t.parent === native.id)) throw new Error('native-child-did-not-run');
    if (await lstat(join(f.dir, 'lane-1.receipt.json')).catch(() => undefined)) throw new Error('native-lane-used-runner');
    assertions.push('native:pstack:poteto-agent');
    const paths = [join(f.dir, 'pstack-models.md')];
    for (const [index, lane] of GROK_LANES.entries()) {
      if (!('provider' in lane)) continue;
      const at = (name: string) => join(f.dir, `lane-${index + 1}.${name}`);
      if (!record.commands.some(c => c.includes('pstack-runner') && c.includes('--parent grok') && c.includes(`--provider ${lane.provider}`))) throw new Error(`runner-not-run:${lane.provider}`);
      grokReceipt(JSON.parse(await readFile(at('receipt.json'), 'utf8')), lane, at('output.md'), record.started);
      if (!(await readFile(at('output.md'), 'utf8')).includes(markers[index]!)) throw new Error(`marker-missing:${lane.provider}`);
      assertions.push(`runner:${lane.descriptor}`);
      paths.push(at('receipt.json'), at('output.md'));
    }
    const exchange = join(f.dir, 'native-lane.json');
    await writeFile(exchange, JSON.stringify({ request: native.input, response: completed }, null, 2));
    return { assertions: [...assertions, 'markers-returned'], files: [exchange, ...paths] };
  },
};

const GROK_SETUP_DESCRIPTOR = 'grok:grok-4.7@low';
const grokSetup: Case = {
  id: 'configure',
  prompt: f => `${invoke(f.harness, 'setup-pstack', `Use these answers and ask nothing else. Role assignments: change every role assigned to a model-matrix family to the Grok family, and keep inherit-parent and auto roles unchanged. Grok requested effort: low. Decline every writer sandbox opt-in. I confirm every write. Write the setup report to ${join(f.dir, 'result.md')}.`)} Do not push, post, or contact GitHub.`,
  async assert(record, f) {
    const sheet = join(f.configHome, 'rules/pstack-models.md'), assertions = [await grokSkill(record, f, 'setup-pstack'), await written(record, sheet)];
    const text = await readFile(sheet, 'utf8'), descriptors = text.match(DESCRIPTOR) ?? [];
    if (!descriptors.length || descriptors.some(d => d !== GROK_SETUP_DESCRIPTOR)) throw new Error('sheet-descriptors-mismatch');
    if (settingLines(text).some(line => line.endsWith(': full-access'))) throw new Error('setting-full-access');
    return { assertions: [...assertions, `sheet:${GROK_SETUP_DESCRIPTOR}`, 'no-full-access'], files: [sheet] };
  },
};

export function recipe(feature: string, harness: Harness, routes: string[] = []): Case[] {
  if (harness === 't3') {
    if (feature === 'dispatch') return [t3Dispatch];
    if (feature === 'setup') return [t3Setup];
    throw new Error(`missing-recipe:${harness}/${feature}`);
  }
  if (harness === 'grok') {
    if (feature === 'dispatch') return [grokDispatch];
    if (feature === 'setup') return [grokSetup];
    throw new Error(`missing-recipe:${harness}/${feature}`);
  }
  if (feature === 'assets:codex') throw new Error('unsupported-native-consumer:assets:codex');
  if (feature === 'project-skill') return [projectSkill];
  if (feature === 'hook:startup') return [startupHook];
  if (feature === 'runner') return runner(harness, routes);
  const writers = /^writers(?::([a-z]+))?$/.exec(feature);
  if (writers) {
    const cases = [...PROVIDER_WRITERS.map(([descriptor, optIn]) => providerWriter(descriptor, optIn)), museWriter, museReader];
    return writers[1] === undefined ? cases : cases.filter(c => c.id.startsWith(`${writers[1]}-`));
  }
  if (feature === 'setup' || feature === 'skill-invocation:setup-pstack') return setup;
  if (feature === 'catalog') return catalog(harness);
  if (feature === 'shipped-tools') return [shippedTools];
  if (feature === 'shipped-tools:watch-pr') return [watchPr, startupHook];
  if (feature === 'agent-preload:poteto-agent' && harness === 'claude') return [agentPreload];
  if (feature === 'skill-invocation:reflect') return reflect(harness);
  const skill = /^skill-invocation:([a-z][a-z0-9-]+)$/.exec(feature)?.[1];
  if (!skill) throw new Error(`missing-recipe:${harness}/${feature}`);
  return [overrides[skill] ?? skillCase(skill, 'Apply it to the task in $DIR/TASK.md.')];
}
