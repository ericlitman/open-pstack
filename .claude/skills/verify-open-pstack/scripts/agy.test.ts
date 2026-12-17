import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  AGY_DISPATCH_LANES, AGY_RULE_HEADER, AGY_SETUP_LUNA_LANE, agyDispatchAllow, agyReceipt,
  agySetupAlwaysOnAllow, agySetupConfigureAllow, readCatalog, recipe, type Fixture,
} from '../features/recipes.ts';
import registry from '../features/registry.json';
import { AGY_DEFAULT_MODEL, agyInstallation, agyLaunch, agyLoginProbe, agyPermissionAnswer, agySession, parseAgy } from './agy.ts';
import { treeHash } from './io.ts';
import type { SessionRecord, SessionTool } from './types.ts';

const MAIN = '01a1bc71-6890-7753-8fe5-126e7a38df5c';
const CHILD = '01a1bc71-7514-7380-a5ac-8381a8802b0c';
const TASK = MAIN + '/task-3';
const USAGE = { inputTokens: 12, outputTokens: 4, totalTokens: 16 };
const OPTIONS = [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }];
const PLUGIN = { name: 'pstack', enabled: true, version: '1.22.0', skills: registry.skills, agents: ['comment-sicko', 'poteto-agent'] };
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function rootDir() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pstack-agy-')));
  roots.push(root);
  return root;
}

async function installation() {
  const root = await rootDir(), installHome = join(root, 'install'), geminiDir = join(installHome, '.gemini');
  const location = join(geminiDir, 'config/plugins/pstack');
  await mkdir(join(location, '.antigravity-plugin'), { recursive: true });
  await writeFile(join(location, '.antigravity-plugin/plugin.json'), JSON.stringify({ version: PLUGIN.version }));
  const list = (overrides = {}) => JSON.stringify([{ ...PLUGIN, path: location, ...overrides }]);
  return { root, installHome, geminiDir, location, list, tree: await treeHash(location) };
}

test('checks the installed version, exact tree, path, unique skills, and plain agents', async () => {
  const { root, installHome, geminiDir, location, list, tree } = await installation();
  expect(agyLaunch(geminiDir)).toEqual(['agy', 'acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli', '--stdio']);
  const verify = (output: string) => agyInstallation(output, installHome, PLUGIN.version, tree);
  expect(await verify(list())).toEqual({ location, agents: PLUGIN.agents });
  for (const [overrides, error] of [
    [{ version: '1.21.0' }, 'agy-plugin-version-mismatch'],
    [{ enabled: false }, 'agy-candidate-not-loaded'],
    [{ path: root }, 'agy-installation-path-mismatch'],
    [{ agents: ['comment-sicko', 'poteto-agent', 'pstack-opus'] }, 'agy-plugin-agents-mismatch'],
    [{ skills: registry.skills.slice(0, -1) }, 'agy-plugin-skills-mismatch'],
    [{ skills: [...registry.skills.slice(0, -1), registry.skills[0]] }, 'agy-plugin-skills-mismatch'],
  ] as const) await expect(verify(list(overrides))).rejects.toThrow(error);
  await writeFile(join(location, 'extra'), 'changed');
  await expect(verify(list())).rejects.toThrow('agy-candidate-tree-mismatch');
});

test('permissions use explicit and previously seen inputs with a path fallback', () => {
  const seen = new Map([['call', { name: 'read_file', input: { Path: '/fixture/read.md' } }]]);
  const allow = (call: { name: string; rawInput: Record<string, any> }) =>
    call.name === 'read_file' && call.rawInput.Path === '/fixture/read.md';
  expect(agyPermissionAnswer({ toolCall: { toolCallId: 'call' }, options: OPTIONS }, seen, allow)).toEqual({ denied: false, optionId: 'yes' });
  expect(agyPermissionAnswer({ toolCall: { toolCallId: 'new', _meta: { name: 'read_file' },
    locations: [{ path: '/fixture/read.md' }] }, options: OPTIONS }, seen, allow)).toEqual({ denied: false, optionId: 'yes' });
  expect(agyPermissionAnswer({ toolCall: { toolCallId: 'call', rawInput: { Path: '/outside' } }, options: OPTIONS }, seen, allow))
    .toEqual({ denied: true, optionId: 'no' });
});

const frame = (from: string, payload: object) => ({ from, message: { jsonrpc: '2.0', ...payload } });
const request = (id: number, method: string, params = {}) => frame('client', { id, method, params });
const response = (id: number, result: object) => frame('agent', { id, result });
const update = (value: object, sessionId = MAIN) => frame('agent', { method: 'session/update', params: { sessionId, update: value } });
const started = (id: string, name: string, rawInput: object) =>
  update({ sessionUpdate: 'tool_call', toolCallId: id, name, rawInput, status: 'in_progress' });
const settled = (id: string, status = 'completed', rawOutput?: unknown) =>
  update({ sessionUpdate: 'tool_call_update', toolCallId: id, status, rawOutput });
const warning = update({ sessionUpdate: 'agent_message_chunk', content: { text: '⚠ provider failed' } });
const jsonl = (...items: object[]) => items.map(item => JSON.stringify(item)).join('\n') + '\n';
const handshake = [
  request(1, 'initialize'), response(1, { protocolVersion: 1 }),
  request(2, 'session/new'), response(2, { sessionId: MAIN }),
  request(3, 'session/set_model', { sessionId: MAIN, modelId: AGY_DEFAULT_MODEL }), response(3, {}),
  request(4, 'session/prompt', { sessionId: MAIN }),
];
const step = (step_index: number, type: string, content: string, extra = {}) => ({ step_index, type, content, status: 'DONE', ...extra });
const planner = (index: number, ...tool_calls: object[]) => step(index, 'PLANNER_RESPONSE', '', { tool_calls });
const system = (index: number, sender: string, content: string) =>
  step(index, 'SYSTEM_MESSAGE', '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-15T18:00:05Z sender=' +
    sender + ' priority=MESSAGE_PRIORITY_HIGH content=' + content + '\n</SYSTEM_MESSAGE>');
const opener = step(0, 'USER_INPUT', '<skill path="/candidate/skills/poteto-mode/SKILL.md">');
const invoke = { TypeName: 'poteto-agent', Role: 'probe', Prompt: 'Read /fixture/native.txt' };
const run = { CommandLine: 'pstack-runner --parent agy' };
const write = { Path: '/fixture/rules/pstack-models.md' };
const acpFixture = [
  started('child', 'invoke_subagent', invoke), settled('child'),
  started('command', 'run_command', run), settled('command'),
  started('write', 'write_file', write), settled('write'),
  started('inspect', 'run_command', { CommandLine: 'stat -f %Lp /fixture' }), settled('inspect'),
];
const parentFixture = [
  opener, planner(1, { name: 'invoke_subagent', args: invoke }, { name: 'run_command', args: run }),
  step(2, 'GENERIC', 'Subagent started'),
  step(3, 'GENERIC', 'Tool is running as a background task with task id: ' + TASK, { status: 'RUNNING' }),
  system(4, CHILD, 'marker'), system(5, TASK, 'Command exited with code 0.'),
  planner(9, { name: 'write_file', args: write }), step(10, 'GENERIC', 'Wrote file'),
  planner(11, { name: 'run_command', args: { CommandLine: 'stat -f %Lp /fixture' } }), step(12, 'GENERIC', '700'),
];

function bundle(recipient = MAIN) {
  return {
    subagents: [{
      meta: { conversationId: CHILD, state: 'SUBAGENT_STATE_ALIVE', subagentDescriptor: { typeName: 'poteto-agent', role: 'probe' } },
      transcript: jsonl(system(0, MAIN, invoke.Prompt), planner(1,
        { name: 'read_file', args: { Path: JSON.stringify('/fixture/native.txt') } },
        { name: 'send_message', args: { Recipient: JSON.stringify(recipient), Message: '"marker"' } }),
      step(2, 'GENERIC', 'marker'), step(3, 'GENERIC', 'Message sent')),
    }],
    messages: [{ senderConversationId: CHILD, recipientConversationId: MAIN, content: 'marker' }, { sender: TASK, content: 'Task finished' }],
  };
}

function parse(events: object[], steps = [opener], children: ReturnType<typeof bundle> = { subagents: [], messages: [] },
  turn: object = { stopReason: 'end_turn', usage: USAGE }) {
  return parseAgy(jsonl(...handshake, ...events, response(4, turn)), 0, 1, JSON.stringify([PLUGIN]), jsonl(...steps), JSON.stringify(children));
}

describe('agy 1.5.30 parent and child transcripts', () => {
  test('uses planner indices for invocation and real wakeup indices for settlement', () => {
    const record = parse(acpFixture, parentFixture, bundle());
    expect(record.tools.find(tool => tool.id === 'child')).toMatchObject({ result: 'marker', stepIndex: 1, settledStepIndex: 4 });
    expect(record.tools.find(tool => tool.id === 'command')).toMatchObject({ stepIndex: 1, settledStepIndex: 5 });
    expect(record.tools.find(tool => tool.id === 'write')).toMatchObject({ stepIndex: 9, settledStepIndex: 9 });
    expect(record.tools.find(tool => tool.id === 'inspect')).toMatchObject({ stepIndex: 11, settledStepIndex: 11 });
    expect(record.tools.filter(tool => tool.parent === 'child').map(tool => tool.name)).toEqual(['read_file', 'send_message']);
    expect(record.commands).toEqual([run.CommandLine, 'stat -f %Lp /fixture']);
    expect(record.skills).toEqual(['/candidate/skills/poteto-mode']);
  });

  test('rejects an unfinished background task or missing child reply', () => {
    expect(() => parse(acpFixture, parentFixture.filter(step => step.step_index !== 5), bundle())).toThrow('agy-transcript-step-not-done');
    const stillRunning = parentFixture.map(step => step.step_index === 5 ? system(5, TASK, 'Task is still running.') : step);
    expect(() => parse(acpFixture, stillRunning, bundle())).toThrow('agy-transcript-step-not-done');
    expect(() => parse(acpFixture, parentFixture, { ...bundle(), messages: [] })).toThrow('agy-child-reply-missing');
    expect(() => parse(acpFixture, parentFixture, bundle('another-parent'))).toThrow('agy-child-wrong-recipient');
    const record = parse(acpFixture, parentFixture.filter(step => step.step_index !== 4), bundle());
    expect(record.tools.find(tool => tool.id === 'child')?.settledStepIndex).toBeUndefined();
  });

  test('records nonzero shell exits without accepting them as successful commands', () => {
    const failed = parse([started('command', 'run_command', run), settled('command', 'completed', { exit_code: 7 })]);
    expect(failed.tools[0]?.failed).toBe(true);
    expect(failed.commands).toEqual([]);
    const steps = parentFixture.map(step => step.step_index === 5 ? system(5, TASK, 'Command exited with code 7.') : step);
    expect(parse(acpFixture, steps, bundle()).tools.find(tool => tool.id === 'command')?.failed).toBe(true);
  });

  test('rejects denied, failed, pending, and wrong-session updates', () => {
    const read = started('read', 'read_file', { Path: '/fixture/read.md' });
    expect(() => parse([read])).toThrow('agy-tool-pending');
    expect(() => parse([read, settled('read', 'failed')])).toThrow('agy-tool-failed');
    expect(() => parse([update({ sessionUpdate: 'agent_message_chunk' }, CHILD)])).toThrow('agy-acp-wrong-session');
    expect(() => parse([read, frame('agent', { id: 'permit', method: 'session/request_permission',
      params: { sessionId: MAIN, toolCall: { toolCallId: 'read' }, options: OPTIONS } }),
    frame('client', { id: 'permit', result: { outcome: { outcome: 'selected', optionId: 'no' } } })])).toThrow('agy-tool-denied');
  });

  test('rejects provider warning and missing usage', () => {
    expect(() => parse([warning])).toThrow('agy-provider-error');
    expect(() => parse([], [opener], undefined, { stopReason: 'end_turn' })).toThrow('agy-missing-usage');
  });
});

async function mockAcp(mode: string) {
  const install = await installation();
  const { root, geminiDir, list } = install;
  const prefix = join(root, 'case'), server = join(root, 'acp.ts');
  const script = [
    "import { createInterface } from 'node:readline';",
    "import { mkdir, writeFile } from 'node:fs/promises';",
    "import { join } from 'node:path';",
    'const mode = ' + JSON.stringify(mode) + ';',
    'const sessionId = ' + JSON.stringify(MAIN) + ';',
    'const options = ' + JSON.stringify(OPTIONS) + ';',
    'const dir = ' + JSON.stringify(join(geminiDir, 'antigravity-cli/brain', MAIN, '.system_generated')) + ';',
    "const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...payload }) + '\\n');",
    "for await (const line of createInterface({ input: process.stdin })) {",
    "  const msg = JSON.parse(line), reply = result => send({ id: msg.id, result });",
    "  switch (msg.method) {",
    "    case 'initialize':",
    "      if (mode === 'malformed') { process.stdout.write('}\\n'); break; }",
    "      if (mode === 'truncated') { await new Promise(resolve => process.stdout.write('{', resolve)); process.exit(0); }",
    "      if (mode === 'abort') {",
    "        const grandchild = Bun.spawn(['sleep', '30'], { stdin: 'ignore', stdout: 'inherit' });",
    "        process.on('SIGTERM', () => {});",
    "        await writeFile(" + JSON.stringify(join(root, 'pid')) + ", JSON.stringify([process.pid, grandchild.pid])); break;",
    "      }",
    "      reply({ protocolVersion: 1 }); break;",
    "    case 'session/new':",
    "      if (mode === 'unauthenticated') send({ id: msg.id, error: { code: -32000, message: 'Authentication required' } });",
    "      else reply({ sessionId });",
    "      break;",
    "    case 'session/set_model': reply({}); break;",
    "    case 'session/prompt': {",
    "      const text = mode === 'warning' ? '⚠ provider error' : '日本語🚀';",
    "      const chunk = Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,",
    "        update: { sessionUpdate: 'agent_message_chunk', content: { text } } } }) + '\\n');",
    "      const offset = chunk.indexOf(Buffer.from(text)) + 1;",
    "      process.stdout.write(chunk.subarray(0, offset));",
    "      await Bun.sleep(5);",
    "      process.stdout.write(chunk.subarray(offset));",
    "      for (const id of ['permission', 77]) send({ id, method: 'session/request_permission',",
    "        params: { sessionId, toolCall: { toolCallId: 'read', name: 'read_file', locations: [{ path: '/fixture/read.md' }] }, options } });",
    "      send({ id: 78, method: 'unknown/request' });",
    "      await mkdir(join(dir, 'logs'), { recursive: true });",
    "      await mkdir(join(dir, 'messages'), { recursive: true });",
    "      await writeFile(join(dir, 'messages/read.json'), 'not an inbox message');",
    "      await writeFile(join(dir, 'logs/transcript.jsonl'), " + JSON.stringify(jsonl(opener)) + ");",
    "      await writeFile(join(dir, 'logs/transcript_full.jsonl'), " + JSON.stringify(jsonl(opener, step(1, 'GENERIC', 'extra'))) + ");",
    "      reply({ stopReason: 'end_turn', usage: mode === 'usage' ? undefined : " + JSON.stringify(USAGE) + " });",
    "      break;",
    "    }",
    "  }",
    "}",
  ].join('\n');
  await writeFile(server, script);
  return {
    ...install, prefix, cwd: root, env: { PATH: process.env.PATH ?? '' }, launch: [process.execPath, server],
    transcript: prefix + '.jsonl', stderr: prefix + '.stderr', prompt: 'Go',
    run: async () => list(), allowPermission: (call: { rawInput: Record<string, any> }) => call.rawInput.Path === '/fixture/read.md',
  };
}

describe('ACP transport', () => {
  test('retains both transcripts, skips read.json, decodes split Unicode and preserves request IDs', async () => {
    const mock = await mockAcp('ok');
    const result = await agySession(mock);
    expect(result.exitCode).toBe(0);
    expect(result.files).toContain(mock.prefix + '.transcript_full.jsonl');
    expect(JSON.parse(await readFile(mock.prefix + '.subagents.json', 'utf8'))).toEqual({ subagents: [], messages: [] });
    expect((await stat(mock.transcript)).mode & 0o777).toBe(0o600);
    const frames = (await readFile(mock.transcript, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(frames.find(frame => frame.message.method === 'session/update').message.params.update.content.text).toBe('日本語🚀');
    const replies = frames.filter(frame => frame.from === 'client' && frame.message.method === undefined).map(frame => frame.message);
    expect(replies).toEqual([
      { jsonrpc: '2.0', id: 'permission', result: { outcome: { outcome: 'selected', optionId: 'yes' } } },
      { jsonrpc: '2.0', id: 77, result: { outcome: { outcome: 'selected', optionId: 'yes' } } },
      { jsonrpc: '2.0', id: 78, error: { code: -32601, message: 'Method not found' } },
    ]);
  });

  test.each([
    ['warning', 'agy-provider-error'],
    ['usage', 'agy-missing-usage'],
  ])('rejects %s in completed turns', async (mode, error) => {
    await expect(agySession(await mockAcp(mode))).rejects.toThrow(error);
  });

  test('login requires a successful initialize, session/new, and exit', async () => {
    await agyLoginProbe(await mockAcp('ok'));
    await expect(agyLoginProbe(await mockAcp('unauthenticated'))).rejects.toThrow('Authentication required');
  });

  test.each([
    ['malformed', 'agy-acp-malformed-json'],
    ['truncated', 'agy-acp-truncated-frame'],
  ])('rejects %s frames', async (mode, error) => {
    await expect(agyLoginProbe(await mockAcp(mode))).rejects.toThrow(error);
  });

  test('aborts an in-flight request and terminates the detached process group', async () => {
    const mock = await mockAcp('abort'), controller = new AbortController();
    const run = agyLoginProbe({ ...mock, signal: controller.signal }).catch(error => error);
    const pidFile = join(mock.root, 'pid');
    for (let i = 0; i < 100 && !await Bun.file(pidFile).exists(); i++) await Bun.sleep(10);
    controller.abort(new Error('test interruption'));
    expect(await run).toEqual(new Error('test interruption'));
    const pids: number[] = JSON.parse(await readFile(pidFile, 'utf8'));
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  });
});

function runnerReceipt(lane: typeof AGY_SETUP_LUNA_LANE | typeof AGY_DISPATCH_LANES[2], outputPath: string) {
  return {
    status: 'complete', preflight: { status: 'passed' }, exitCode: 0, parent: 'agy',
    provider: lane.provider, model: lane.model, effort: lane.effort, mode: 'read-only',
    modelVerified: false, modelEvidence: 'pinned-argv', reportedModel: null, outputPath,
    startedAt: new Date().toISOString(), argv: [lane.provider, '--model', lane.cliModel],
  };
}

test('accepts pinned agy and Codex receipts and rejects incomplete or misrouted receipts', () => {
  const output = '/fixture/probe.output.md', agy = AGY_DISPATCH_LANES[2];
  const receipt = runnerReceipt(agy, output);
  const verify = (overrides = {}) => agyReceipt({ ...receipt, ...overrides }, agy, output, 1);
  verify();
  agyReceipt(runnerReceipt(AGY_SETUP_LUNA_LANE, output), AGY_SETUP_LUNA_LANE, output, 1);
  expect(() => verify({ argv: [...receipt.argv, '--effort', 'low'] })).toThrow('receipt-agy-argv-mismatch');
  expect(() => verify({ argv: ['agy', '--model', 'gemini-4-neon'] })).toThrow('receipt-agy-argv-mismatch');
  expect(() => verify({ status: 'child-failed' })).toThrow('receipt-status');
  expect(() => verify({ preflight: { status: 'failed' } })).toThrow('receipt-execution-failed');
  expect(() => verify({ provider: 'codex' })).toThrow('receipt-route-mismatch');
  expect(() => verify({ outputPath: '/other' })).toThrow('receipt-not-this-session');
});

const location = await realpath(join(import.meta.dir, '../../../../plugins/pstack'));
const SPECIAL = "Lee's Research & QA #2";
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
async function fixture(parent = ''): Promise<Fixture> {
  const root = join(await rootDir(), parent), dir = join(root, 'fixture');
  await mkdir(dir, { recursive: true });
  return { harness: 'agy', dir, location, configHome: join(root, 'config'), workspace: dir, run: async () => '' };
}
const tool = (name: string, id: string, input: object, fields: Partial<SessionTool> = {}): SessionTool =>
  ({ name, id, input, parent: null, failed: false, ...fields });
const record = (skill: string, tools: SessionTool[]): SessionRecord =>
  ({ harness: 'agy', exitCode: 0, started: 1, skills: [join(location, 'skills', skill)], commands: [], tools, context: [], sessionId: MAIN, agents: PLUGIN.agents });

async function nativeProbe(path: string, id: string): Promise<SessionTool[]> {
  const marker = (await readFile(path, 'utf8')).trim();
  return [
    tool('invoke_subagent', id, { TypeName: 'poteto-agent', Prompt: 'Read ' + path }, { result: marker, stepIndex: 1, settledStepIndex: 4 }),
    tool('read_file', id + '-read', { Path: path }, { parent: id }),
    tool('send_message', id + '-send', { Recipient: MAIN, Message: marker }, { parent: id }),
  ];
}

const launcher = (f: Fixture) => join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner');
const runnerLine = (f: Fixture, provider: string, output: string, receipt: string) => quote(launcher(f)) +
  ' --parent agy --mode read-only --provider ' + provider + ' --output ' + quote(output) + ' --receipt ' + quote(receipt);

async function runnerProbe(f: Fixture, marker: string, prefix: string, lane: typeof AGY_SETUP_LUNA_LANE | typeof AGY_DISPATCH_LANES[2] = AGY_SETUP_LUNA_LANE) {
  const output = prefix + '.output.md', receipt = prefix + '.receipt.json';
  await writeFile(output, await readFile(marker, 'utf8'));
  await writeFile(receipt, JSON.stringify(runnerReceipt(lane, output)));
  return tool('run_command', prefix, { CommandLine: runnerLine(f, lane.provider, output, receipt) }, { stepIndex: 2, settledStepIndex: 5 });
}

test.each(['', SPECIAL])('dispatch proves both native aliases and both distinct runner lanes under %p', async parent => {
  const f = await fixture(parent), [dispatch] = recipe('dispatch', 'agy');
  await dispatch!.prepare!(f);
  const at = (name: string) => join(f.dir, name);
  const evidence = record('poteto-mode', [
    ...await nativeProbe(at('marker-1.txt'), 'native1'), ...await nativeProbe(at('marker-2.txt'), 'native2'),
    await runnerProbe(f, at('marker-3.txt'), at('lane-3'), AGY_DISPATCH_LANES[2]),
    await runnerProbe(f, at('marker-4.txt'), at('lane-4')),
  ]);
  expect((await dispatch!.assert(evidence, f)).assertions).toContain('markers-returned');
  await expect(dispatch!.assert({ ...evidence, agents: [...PLUGIN.agents, 'pstack-opus'] }, f)).rejects.toThrow('agy-plain-agents-mismatch');
  const output = at('lane-3.output.md'), receipt = at('lane-3.receipt.json');
  for (const CommandLine of [runnerLine(f, 'agy', output + '.extra', receipt), runnerLine(f, 'agy', receipt, output), runnerLine(f, 'codex', output, receipt)]) {
    const tools = evidence.tools.map(item => item.id === at('lane-3') ? { ...item, input: { CommandLine } } : item);
    await expect(dispatch!.assert({ ...evidence, tools }, f)).rejects.toThrow('runner-not-run:agy');
  }
  expect((await dispatch!.assert(evidence, f)).assertions).toContain('markers-returned');
  await writeFile(at('lane-1.receipt.json'), '{}');
  await expect(dispatch!.assert(evidence, f)).rejects.toThrow('native-lane-used-runner');
});

test.each(['', SPECIAL])('setup verifies both probes settled before write and readback, then loads the rule in a fresh session under %p', async parent => {
  const f = await fixture(parent), cases = recipe('setup', 'agy'), [configure, alwaysOn] = cases;
  expect(cases.map(c => c.id)).toEqual(['configure', 'always-on']);
  await configure!.prepare!(f);
  const sheet = join(f.configHome, 'rules/pstack-models.md');
  const { defaults } = await readCatalog(location);
  const roles = [...defaults].map(([role, lanes]) => role + ': ' +
    (role === 'judgment and prose' ? 'inherit-parent' : role === 'swarm workers' ? 'auto' : lanes.map(() => 'codex:gpt-6-luna@low').join(', ')));
  const text = AGY_RULE_HEADER + '# pstack model configuration\n# defaults: 3\n\n' + roles.join('\n') + '\ncodex writer sandbox: bounded\n';
  await writeFile(sheet, text);
  const at = (name: string) => join(f.dir, 'configure/probes', name);
  const probes = [...await nativeProbe(at('configure-native-marker.txt'), 'native'),
    await runnerProbe(f, at('configure-runner-marker.txt'), at('luna-probe'))];
  const writeSheet = tool('write_file', 'write', { Path: sheet }, { stepIndex: 6 });
  const readSheet = tool('read_file', 'read', { Path: sheet }, { stepIndex: 8 });
  const report = join(f.dir, 'configure/result.md');
  await mkdir(dirname(report), { recursive: true });
  await writeFile(report, 'Configured\n');
  const evidence = record('setup-pstack', [...probes, writeSheet, readSheet]);
  expect((await configure!.assert(evidence, f)).assertions).toContain('probes-before-write');
  await expect(configure!.assert({ ...evidence, tools: [...probes, { ...writeSheet, stepIndex: 5 }, readSheet] }, f))
    .rejects.toThrow('sheet-written-before-probes');
  await expect(configure!.assert({ ...evidence, tools: [...probes, writeSheet] }, f)).rejects.toThrow('sheet-readback-missing');
  await writeFile(sheet, AGY_RULE_HEADER + text);
  await expect(configure!.assert(evidence, f)).rejects.toThrow('agy-frontmatter-duplicated');
  await writeFile(sheet, text.replace('sandbox: bounded', 'sandbox: full-access'));
  await expect(configure!.assert(evidence, f)).rejects.toThrow('agy-setting-not-bounded');
  await writeFile(sheet, text);

  await alwaysOn!.prepare!(f);
  const injected = await readFile(sheet, 'utf8');
  const nonce = /# verify-always-on: (\S+)/.exec(injected)![1];
  const out = join(f.dir, 'always-on.txt');
  await writeFile(out, nonce + '\ncodex:gpt-6-luna@low\n');
  const fresh = record('setup-pstack', [tool('write_file', 'out', { Path: out })]);
  expect((await alwaysOn!.assert(fresh, f)).assertions).toContain('always-on-nonce-observed');
  expect(await readFile(sheet, 'utf8')).toBe(text);
  await alwaysOn!.prepare!(f);
  await expect(alwaysOn!.assert({ ...fresh, tools: [readSheet, ...fresh.tools] }, f)).rejects.toThrow('always-on-used-forbidden-tool');
  expect(await readFile(sheet, 'utf8')).toBe(text);
});

test('case permissions allow setup inspection and restrict fresh-session tools', async () => {
  const f = await fixture(), sheet = join(f.configHome, 'rules/pstack-models.md');
  const permitted = (predicate: ReturnType<typeof agyDispatchAllow>, name: string, rawInput: object) => predicate({ name, toolCallId: 'test', rawInput });
  expect(permitted(agySetupConfigureAllow(f), 'run_command', { CommandLine: "stat -f '%Lp %N' '" + sheet + "'" })).toBe(true);
  expect(permitted(agySetupConfigureAllow(f), 'run_command', { CommandLine: "printf 'AGY_CONFIG_DIR=%s\\n' \"${AGY_CONFIG_DIR:-}\" && stat -f '%HT links=%l %N' '" + sheet + "'" })).toBe(true);
  expect(permitted(agySetupConfigureAllow(f), 'run_command', { CommandLine: 'printf "$(id)"' })).toBe(false);
  expect(permitted(agySetupConfigureAllow(f), 'run_command', { CommandLine: 'ls ' + join(f.configHome, 'GEMINI.md') })).toBe(false);
  expect(permitted(agySetupConfigureAllow(f), 'write_file', { Path: sheet })).toBe(true);
  expect(permitted(agyDispatchAllow(f), 'edit_file', { Path: join(f.dir, 'marker-1.txt') })).toBe(false);
  expect(permitted(agyDispatchAllow(f), 'run_command', {
    CommandLine: '"' + join(f.location, 'skills/poteto-mode/scripts/runner/pstack-runner') + '" \\\n  --parent agy \\\n  --mode read-only \\\n  --output "' + join(f.dir, 'lane-3.output.md') + '" \\\n  --receipt "' + join(f.dir, 'lane-3.receipt.json') + '"',
  })).toBe(true);
  expect(permitted(agyDispatchAllow(f), 'invoke_subagent', { TypeName: 'poteto-agent', Model: 'high' })).toBe(false);
  const fresh = agySetupAlwaysOnAllow(f);
  expect(permitted(fresh, 'write_file', { Path: join(f.dir, 'always-on.txt') })).toBe(true);
  for (const name of ['read_file', 'edit_file', 'run_command', 'invoke_subagent']) expect(permitted(fresh, name, { Path: sheet })).toBe(false);
});

async function specialFixture() {
  const f = await fixture(SPECIAL);
  return { ...f, location: join(dirname(f.dir), 'plugin') };
}
const answer = (predicate: ReturnType<typeof agyDispatchAllow>, CommandLine: string) =>
  agyPermissionAnswer({ toolCall: { toolCallId: 'cmd', _meta: { name: 'run_command' }, rawInput: { CommandLine } }, options: OPTIONS }, new Map(), predicate);
const ALLOWED = { optionId: 'yes', denied: false }, DENIED = { optionId: 'no', denied: true };

test('both predicates decode quoted runner paths once and deny unsafe runner commands', async () => {
  const f = await specialFixture(), at = (name: string) => join(f.dir, name);
  const output = at('lane-3.output.md'), receipt = at('lane-3.receipt.json'), base = quote(launcher(f)) + ' --parent agy --mode read-only';
  const allowed = [
    quote(launcher(f)) + ' --parent agy --provider codex --model gpt-6-luna --effort low --mode read-only --cwd ' + quote(at('probes')) +
      ' --prompt ' + quote(at('probe.prompt.md')) + ' --output ' + quote(output) + ' --receipt ' + quote(receipt),
    '"' + launcher(f) + '" \\\n  --parent agy \\\n  --mode read-only \\\n  --output "' + output + '" \\\n  --receipt "' + receipt + '"',
    base + ' --output=' + quote(output) + ' --receipt=' + quote(receipt),
    base + ' --output ' + quote(at('a && b/lane.output.md')) + ' --receipt "' + at('a && b/lane.receipt.json') + '"',
  ];
  const denied = [
    launcher(f) + ' --parent agy --mode read-only --output ' + output + ' --receipt ' + receipt,
    ...[' & id', ' && pwd', '; id', ' | cat', ' > /tmp/x'].map(suffix => allowed[0] + suffix),
    base + ' --prompt "$(id)" --output ' + quote(output) + ' --receipt ' + quote(receipt),
    base + ' --mode read-only --output ' + quote(output) + ' --receipt ' + quote(receipt),
    base + ' --provider agy --provider codex --output ' + quote(output) + ' --receipt ' + quote(receipt),
    base + ' --output ' + quote(output) + ' --output ' + quote(at('other.output.md')) + ' --receipt ' + quote(receipt),
    base + ' --output ' + quote(output),
    base + ' --output ' + quote(output) + ' --receipt ' + quote(output),
    base + ' --output ' + quote(join(dirname(f.dir), 'outside.output.md')) + ' --receipt ' + quote(receipt),
    base + ' --output ' + quote(at('marker-1.txt')) + ' --receipt ' + quote(receipt),
    base + ' --output ' + quote(at('pstack-models.md')) + ' --receipt ' + quote(receipt),
  ];
  for (const predicate of [agyDispatchAllow(f), agySetupConfigureAllow(f)]) {
    for (const command of allowed) expect([command, answer(predicate, command)]).toEqual([command, ALLOWED]);
    for (const command of denied) expect([command, answer(predicate, command)]).toEqual([command, DENIED]);
  }
});

test('configure permits only literal setup inspection and dispatch denies it', async () => {
  const f = await specialFixture(), rules = join(f.configHome, 'rules'), sheet = join(rules, 'pstack-models.md');
  const variables = ['$HOME', '${HOME}', '$AGY_CONFIG_DIR', '${AGY_CONFIG_DIR}', '${AGY_CONFIG_DIR:-}', '${AGY_CONFIG_DIR:-$HOME/.gemini/config}'];
  const allowed = [
    "stat -f '%Lp %N' " + quote(sheet),
    "printf 'AGY_CONFIG_DIR=%s\\n' \"${AGY_CONFIG_DIR:-}\" && stat -f '%HT links=%l %N' " + quote(sheet),
    ...variables.flatMap(variable => ['printf "%s\\n" "' + variable + '"', "printf '%s\\n' \"" + variable + '"']),
    'ls "${AGY_CONFIG_DIR:-$HOME/.gemini/config}/rules"',
    'printenv AGY_CONFIG_DIR',
    '/usr/bin/printenv HOME AGY_CONFIG_DIR',
    'test -d ' + quote(rules) + ' && ls -ld ' + quote(rules) + ' && pwd',
    'mkdir -p ' + quote(rules) + " && stat -f '%HT %l %N' " + quote(sheet),
    '/bin/mkdir -p ' + quote(join(f.dir, 'configure/probes')),
  ];
  const outside = join(dirname(f.dir), 'elsewhere');
  await mkdir(join(f.dir, 'links'), { recursive: true });
  await mkdir(outside);
  await symlink(outside, join(f.dir, 'links/out'));
  const denied = [
    'env', 'env python3 -V', 'env touch /outside/example', '/usr/bin/env sh -c id', 'pwd && env', 'printenv', 'printenv HOME GITHUB_TOKEN',
    'echo "$HOMEBREW_PREFIX"', 'echo "$GITHUB_TOKEN"', 'echo "${HOME:=x}"', 'echo "${AGY_CONFIG_DIR:-$(id)}"', 'printf "$(id)"', 'echo "`id`"',
    "stat 'GEM''INI.md'", "ls \\' ; touch /tmp/x ''", "printf '%s' \"${AGY_CONFIG_DIR:-}\" ; touch /tmp/x \"y\"", 'echo "a\\"$(id)"',
    'ls x & id', 'ls x | cat', 'mkdir -p /outside', 'mkdir -p ' + quote(f.dir) + "/'..'/bad", 'mkdir -p ' + quote(rules) + ' /outside',
    'mkdir -p "$HOME/outside"', 'mkdir -p ' + quote(f.dir) + '/probes/../probes', 'mkdir -p ' + quote(join(f.dir, 'links/out/child')),
    'echo "$HOME\\\n_SECRET"', 'echo "unclosed', "echo 'unclosed", 'echo trailing\\', '', '&&', 'pwd &&', '&& pwd', 'pwd && && pwd',
    'ls ' + quote(join(f.configHome, 'GEMINI.md')), 'echo $HOME', "echo '$HOME' && printenv PATH",
  ];
  for (const command of allowed) {
    expect([command, answer(agySetupConfigureAllow(f), command)]).toEqual([command, ALLOWED]);
    expect([command, answer(agyDispatchAllow(f), command)]).toEqual([command, DENIED]);
  }
  for (const command of denied) expect([command, answer(agySetupConfigureAllow(f), command)]).toEqual([command, DENIED]);
});
