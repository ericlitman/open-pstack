import { copyFile, lstat, open, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { agyInstallEnv, command, interruption, track, treeHash, type Command } from './io.ts';
import type { SessionRecord, SessionTool } from './types.ts';

export const AGY_DEFAULT_MODEL = 'gemini-4-neon-low';
export const AGY_PLAIN_AGENTS = ['comment-sicko', 'poteto-agent'] as const;
export const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEPENDENCIES = ['skills/poteto-mode/scripts/node_modules'];
const FILE_PATH_KEYS = ['Path', 'AbsolutePath', 'target_file', 'file_path', 'DirectoryPath'] as const;
type Message = Record<string, any>;
type RpcId = string | number;

export type AgyPermissionPredicate = (call: {
  toolCallId: string;
  name: string;
  rawInput: Message;
}) => boolean;

export type AgyProbe = (options: Omit<AcpConnectionOptions, 'allowPermission'>) => Promise<void>;

export function agyLaunch(geminiDir: string): string[] {
  return ['agy', 'acp', '--gemini-dir', geminiDir, '--app-data-dir', 'antigravity-cli', '--stdio'];
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validUsage(usage: unknown): boolean {
  return isPlainObject(usage) && ['inputTokens', 'outputTokens', 'totalTokens'].some(key => Number.isFinite(usage[key]) && usage[key] >= 0);
}

function toolDetails(raw: Message, prior?: { name: string; input: Message }) {
  const explicit = { ...raw.args, ...raw.rawInput };
  const input = { ...prior?.input };
  if (FILE_PATH_KEYS.some(key => explicit[key] !== undefined)) {
    for (const key of FILE_PATH_KEYS) delete input[key];
  }
  Object.assign(input, explicit);
  const path = raw.locations?.[0]?.path;
  if (typeof path === 'string' && FILE_PATH_KEYS.every(key => input[key] === undefined)) input.Path = path;
  return { name: raw.name || raw._meta?.name || prior?.name || raw.title || '', input };
}

export function agyPermissionAnswer(
  params: Message, seen: ReadonlyMap<string, { name: string; input: Message }>, allow?: AgyPermissionPredicate,
): { optionId: string; denied: boolean } {
  const raw = params.toolCall ?? {}, toolCallId = raw.toolCallId;
  const { name, input } = toolDetails(raw, seen.get(toolCallId));
  const permitted = typeof toolCallId === 'string' && Boolean(toolCallId && name && allow?.({ toolCallId, name, rawInput: input }));
  const kind = permitted ? 'allow_once' : 'reject_once';
  const option = Array.isArray(params.options) && params.options.find(o => o?.kind === kind && typeof o.optionId === 'string');
  if (!option) throw new Error('agy-permission-option-missing:' + kind);
  return { optionId: option.optionId, denied: !permitted };
}

function enabledPstack(output: string): Message {
  let parsed: unknown;
  try { parsed = JSON.parse(output); }
  catch { throw new Error('agy-plugin-list-malformed'); }
  if (!Array.isArray(parsed)) throw new Error('agy-plugin-list-malformed');
  const pstack = parsed.filter((entry): entry is Message => isPlainObject(entry) && entry.name === 'pstack');
  if (pstack.length !== 1 || pstack[0]!.enabled !== true) throw new Error('agy-candidate-not-loaded');
  return pstack[0]!;
}

export async function agyInstallation(output: string, installHome: string, expectedVersion: string, expectedTree: string, expectedSkills = 66) {
  const { path, version, skills, agents } = enabledPstack(output);
  const expectedLocation = join(await realpath(installHome), '.gemini/config/plugins/pstack');
  const location = typeof path === 'string' ? await realpath(path) : undefined;
  if (location !== expectedLocation) throw new Error('agy-installation-path-mismatch');
  if (version !== expectedVersion) throw new Error('agy-plugin-version-mismatch:' + version);
  if (!Array.isArray(skills) || skills.length !== expectedSkills || new Set(skills).size !== expectedSkills || skills.some(s => typeof s !== 'string' || !s)) {
    throw new Error(`agy-plugin-skills-mismatch:${Array.isArray(skills) ? skills.length : 'invalid'}`);
  }
  if (!Array.isArray(agents) || !Bun.deepEquals([...agents].sort(), [...AGY_PLAIN_AGENTS])) {
    throw new Error('agy-plugin-agents-mismatch');
  }
  if (await treeHash(location, DEPENDENCIES) !== expectedTree) throw new Error('agy-candidate-tree-mismatch');
  return { location, agents: [...agents] as string[] };
}

interface AcpConnectionOptions {
  geminiDir: string;
  cwd: string;
  env: Record<string, string>;
  transcript: string;
  stderr: string;
  allowPermission?: AgyPermissionPredicate;
  signal?: AbortSignal;
  launch?: string[];
}

interface AcpDriver {
  request(method: string, params: Record<string, unknown>): Promise<Message>;
  hasProviderWarning(): boolean;
}

function rpcId(id: unknown): RpcId {
  if (typeof id === 'string' || typeof id === 'number' && Number.isFinite(id)) return id;
  throw new Error('agy-acp-invalid-id');
}

function validateRpc(message: unknown): asserts message is Message {
  if (!isPlainObject(message) || message.jsonrpc !== '2.0' || message.method !== undefined && typeof message.method !== 'string') {
    throw new Error('agy-acp-malformed');
  }
}

function rpcResult(message: Message): Message {
  if (message.error !== undefined) throw new Error('agy-acp-error:' + (message.error?.message ?? JSON.stringify(message.error)));
  if (!isPlainObject(message.result)) throw new Error('agy-acp-invalid-result');
  return message.result;
}

async function terminateProcessGroup(child: { pid: number; exited: Promise<number>; exitCode: number | null }) {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    try { process.kill(-child.pid, signal); }
    catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'EPERM' && child.exitCode === null) await Promise.race([child.exited, Bun.sleep(150)]);
      if (code !== 'ESRCH' && !(code === 'EPERM' && child.exitCode !== null)) throw error;
      break;
    }
    if (signal === 'SIGTERM') await Bun.sleep(150);
  }
  await child.exited;
}

function warning(update: Message | undefined): boolean {
  return update?.sessionUpdate === 'agent_message_chunk' && String(update.content?.text ?? update.text ?? '').includes('⚠');
}

function validateTurn(turn: Message): void {
  if (turn.stopReason !== 'end_turn') throw new Error('agy-stop-reason:' + turn.stopReason);
  if (!validUsage(turn.usage)) throw new Error('agy-missing-usage');
}

async function withAgyAcp<T>(options: AcpConnectionOptions, drive: (acp: AcpDriver) => Promise<T>) {
  const signal = options.signal ?? interruption.signal;
  signal.throwIfAborted();
  await using transcript = await open(options.transcript, 'wx', 0o600);
  await using stderr = await open(options.stderr, 'wx', 0o600);
  signal.throwIfAborted();
  const child = Bun.spawn(options.launch ?? agyLaunch(options.geminiDir), {
    cwd: options.cwd, env: options.env, detached: true, stdin: 'pipe', stdout: 'pipe', stderr: stderr.fd,
  });
  const untrack = track(child.pid, child.exited);
  const stdout = child.stdout.getReader();
  const seen = new Map<string, ReturnType<typeof toolDetails>>();
  let nextId = 0, providerWarning = false;
  let pending: { id: number; method: string; resolve: (result: Message) => void; reject: (error: unknown) => void } | undefined;
  let sessionId: string | undefined, failure: unknown, cleanup: Promise<void> | undefined;
  let writes = Promise.resolve();
  const log = (from: string, message: Message) => {
    writes = writes.then(async () => { await transcript.write(JSON.stringify({ from, message }) + '\n'); });
    return writes;
  };
  const reap = () => cleanup ??= terminateProcessGroup(child);
  const stop = (error: unknown) => {
    failure ??= error;
    pending?.reject(failure);
    pending = undefined;
    void reap().then(() => stdout.cancel()).catch(() => {});
  };
  const onAbort = () => stop(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  const send = async (message: Message) => {
    await log('client', message);
    signal.throwIfAborted();
    child.stdin.write(JSON.stringify(message) + '\n');
    await child.stdin.flush();
  };
  const request: AcpDriver['request'] = (method, params) => new Promise((resolve, reject) => {
    if (failure !== undefined) { reject(failure); return; }
    const id = ++nextId;
    pending = { id, method, resolve, reject };
    void send({ jsonrpc: '2.0', id, method, params }).catch(stop);
  });
  const receive = async (line: string) => {
    let message: unknown;
    try { message = JSON.parse(line); } catch { throw new Error('agy-acp-malformed-json'); }
    validateRpc(message);
    await log('agent', message);
    const { method, params } = message;
    if (method === undefined) {
      const id = rpcId(message.id);
      if (!pending || pending.id !== id) throw new Error('agy-acp-unexpected-response-id:' + id);
      const result = rpcResult(message);
      if (pending.method === 'session/new') sessionId = result.sessionId;
      pending.resolve(result);
      pending = undefined;
      return;
    }
    if (method === 'session/update' || method === 'session/request_permission') {
      if (sessionId !== undefined && params?.sessionId !== sessionId) throw new Error('agy-acp-wrong-session');
    }
    if (message.id !== undefined) {
      const id = rpcId(message.id);
      if (method === 'session/request_permission') {
        const { optionId } = agyPermissionAnswer(params ?? {}, seen, options.allowPermission);
        await send({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId } } });
      } else {
        await send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      }
    } else if (method === 'session/update') {
      const update = params?.update;
      if (warning(update)) providerWarning = true;
      if (typeof update?.toolCallId === 'string') seen.set(update.toolCallId, toolDetails(update, seen.get(update.toolCallId)));
    }
  };
  const reader = (async () => {
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let buffer = '';
    for (;;) {
      const { value, done } = await stdout.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) if (line.trim()) await receive(line);
    }
    if ((buffer + decoder.decode()).trim()) throw new Error('agy-acp-truncated-frame');
    if (pending) throw new Error('agy-exited-before-response');
  })().catch(stop);
  const exit = child.exited.then(async exitCode => {
    await reap();
    return exitCode;
  });
  void exit.catch(stop);

  try {
    const value = await drive({ request, hasProviderWarning: () => providerWarning });
    child.stdin.end();
    const exitCode = await exit;
    await reader;
    signal.throwIfAborted();
    if (failure !== undefined) throw failure;
    if (providerWarning) throw new Error('agy-provider-error');
    return { exitCode, value };
  } finally {
    try {
      await reap();
      await stdout.cancel().catch(() => {});
      await exit.catch(() => {});
      await reader;
      await writes.catch(() => {});
    } finally {
      signal.removeEventListener('abort', onAbort);
      untrack();
    }
  }
}

async function openSession(acp: AcpDriver, cwd: string): Promise<string> {
  const init = await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  if (init.protocolVersion !== 1) throw new Error('agy-acp-protocol-mismatch');
  const { sessionId } = await acp.request('session/new', { cwd, mcpServers: [] });
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('agy-session-id-missing');
  return sessionId;
}

export const agyLoginProbe: AgyProbe = async options => {
  const { exitCode } = await withAgyAcp(options, acp => openSession(acp, options.cwd));
  if (exitCode !== 0) throw new Error('agy-acp-exit:' + exitCode);
};

export interface AgySessionOptions extends AcpConnectionOptions {
  location: string;
  tree: string;
  prompt: string;
  prefix: string;
  model?: string;
  expectedVersion?: string;
  expectedSkills?: number;
  run?: Command;
}

export interface AgySubagentBundle {
  subagents: { meta: Message; transcript: string | null }[];
  messages: Message[];
}

const readJson = async (file: string): Promise<Message> => JSON.parse(await readFile(file, 'utf8'));
const jsonFiles = async (dir: string) => (await readdir(dir).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return [];
})).filter(name => name.endsWith('.json')).sort();

export async function agySession(options: AgySessionOptions): Promise<{ exitCode: number; files: string[] }> {
  const { geminiDir, location, prefix, cwd } = options;
  (options.signal ?? interruption.signal).throwIfAborted();
  const installHome = dirname(geminiDir);
  const manifest = await readJson(join(location, '.antigravity-plugin/plugin.json'));
  const listed = await (options.run ?? command)(['agy', 'plugin', 'list', '--json'], { env: agyInstallEnv(installHome), cwd: installHome });
  await agyInstallation(listed, installHome, options.expectedVersion ?? String(manifest.version ?? ''), options.tree, options.expectedSkills);
  const plugins = prefix + '.plugins.json';
  await writeFile(plugins, listed, { mode: 0o600 });

  const modelId = options.model ?? (process.env.PSTACK_VERIFY_AGY_MODEL?.trim() || AGY_DEFAULT_MODEL);
  const { exitCode, value: main } = await withAgyAcp(options, async acp => {
    const sessionId = await openSession(acp, cwd);
    if (!UUID_ID.test(sessionId)) throw new Error('agy-session-id-missing');
    await acp.request('session/set_model', { sessionId, modelId });
    const turn = await acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: options.prompt }] });
    if (acp.hasProviderWarning()) throw new Error('agy-provider-error');
    validateTurn(turn);
    return sessionId;
  });

  const files = [plugins];
  const generated = (id: string) => join(geminiDir, 'antigravity-cli/brain', id, '.system_generated');
  const retain = async (id: string, from: string, to: string) => {
    const src = join(generated(id), 'logs', from + '.jsonl'), dest = prefix + '.' + to + '.jsonl';
    if (!(await lstat(src).catch(() => undefined))?.isFile()) return null;
    await copyFile(src, dest);
    files.push(dest);
    return dest;
  };
  const parent = await retain(main, 'transcript', 'transcript');
  const full = await retain(main, 'transcript_full', parent ? 'transcript_full' : 'transcript');
  if (!parent && !full) throw new Error('agy-native-transcript-missing');
  const subagentDir = join(generated(main), 'subagents'), inbox = join(generated(main), 'messages');
  const subagents: AgySubagentBundle['subagents'] = [];
  const ids = new Set<string>();
  for (const name of await jsonFiles(subagentDir)) {
    const meta = await readJson(join(subagentDir, name));
    const id = meta.conversationId;
    if (typeof id !== 'string' || !SAFE_CONVERSATION_ID.test(id) || ids.has(id)) throw new Error('agy-subagent-id-invalid');
    ids.add(id);
    const child = await retain(id, 'transcript', 'child-' + id) ?? await retain(id, 'transcript_full', 'child-' + id);
    subagents.push({ meta, transcript: child ? await readFile(child, 'utf8') : null });
  }
  const messages = await Promise.all((await jsonFiles(inbox)).filter(name => name !== 'read.json').map(name => readJson(join(inbox, name))));
  const bundled = prefix + '.subagents.json';
  await writeFile(bundled, JSON.stringify({ subagents, messages }), { mode: 0o600 });
  return { exitCode, files: [...files, bundled] };
}

function jsonLines(text: string, label: string): Message[] {
  try {
    const values = text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line));
    if (values.length && values.every(isPlainObject)) return values;
  } catch {}
  throw new Error(label + '-malformed');
}

function commandFailed(output: unknown): boolean {
  const text = isPlainObject(output) ? output.output : output;
  return (isPlainObject(output) && typeof output.exit_code === 'number' && output.exit_code !== 0) ||
    (typeof text === 'string' && /\b(?:exit(?:ed)? (?:with )?code[: ]+)(?!0\b)-?\d+/i.test(text));
}

type ParentCall = SessionTool & { status?: string };

function acpTools(text: string): { main: string; calls: ParentCall[] } {
  const requests = { client: new Map<RpcId, Message>(), agent: new Map<RpcId, Message>() };
  const responses = new Map<string, { params: Message; result: Message }>();
  const calls = new Map<string, ParentCall>();
  const sessions = new Set<unknown>();
  for (const { from, message } of jsonLines(text, 'agy-acp')) {
    validateRpc(message);
    if (from !== 'agent' && from !== 'client') throw new Error('agy-acp-malformed');
    if (message.method === undefined) {
      const id = rpcId(message.id);
      const waiting = from === 'agent' ? requests.client : requests.agent;
      const request = waiting.get(id);
      if (!request) throw new Error('agy-acp-unmatched-response:' + id);
      waiting.delete(id);
      const { method, params } = request;
      if (from === 'agent') responses.set(method, { params, result: rpcResult(message) });
      else if (method === 'session/request_permission') {
        const outcome = message.result?.outcome;
        if (message.error !== undefined || outcome?.outcome !== 'selected' ||
            !params.options?.some((option: Message) => option.kind === 'allow_once' && option.optionId === outcome.optionId)) {
          throw new Error('agy-tool-denied:' + (params.toolCall?.toolCallId ?? id));
        }
      }
      continue;
    }
    const { method, params } = message;
    if (message.id !== undefined) {
      const id = rpcId(message.id);
      const waiting = from === 'agent' ? requests.agent : requests.client;
      if (waiting.has(id)) throw new Error('agy-acp-duplicate-id:' + id);
      waiting.set(id, message);
    } else if (from === 'client') throw new Error('agy-acp-malformed');
    if (from !== 'agent' || !['session/update', 'session/request_permission'].includes(method)) continue;
    sessions.add(params?.sessionId);
    const update = method === 'session/request_permission' ? params?.toolCall : params?.update;
    if (warning(update)) throw new Error('agy-provider-error');
    const id = update?.toolCallId;
    if (typeof id !== 'string' || !id) continue;
    const prior = calls.get(id);
    const { name, input } = toolDetails(update, prior);
    if (update.status === 'failed') throw new Error('agy-tool-failed:' + (name || id));
    const output = update.rawOutput;
    calls.set(id, {
      id, name, input, parent: null,
      status: prior?.status === 'completed' ? prior.status : update.status ?? prior?.status,
      result: output == null ? prior?.result : typeof output === 'string' ? output : output.output ?? JSON.stringify(output),
      failed: Boolean(prior?.failed || name === 'run_command' && commandFailed(output)),
    });
  }
  if (requests.client.size || requests.agent.size) throw new Error('agy-acp-unanswered-request');
  const main = responses.get('session/new')?.result.sessionId;
  if (typeof main !== 'string' || !UUID_ID.test(main)) throw new Error('agy-session-id-missing');
  if ([...sessions].some(id => id !== main)) throw new Error('agy-acp-wrong-session');
  const model = responses.get('session/set_model')?.params;
  if (model?.sessionId !== main || typeof model.modelId !== 'string' || !model.modelId) throw new Error('agy-model-not-set');
  const turn = responses.get('session/prompt');
  if (turn?.params.sessionId !== main) throw new Error('agy-prompt-response-missing');
  validateTurn(turn.result);
  for (const call of calls.values()) {
    if (!call.name) throw new Error('agy-tool-unnamed:' + call.id);
    if (call.status !== 'completed') throw new Error('agy-tool-pending:' + call.name);
  }
  return { main, calls: [...calls.values()] };
}

function indexedSteps(text: string, label: string): Map<number, Message> {
  return new Map(jsonLines(text, label).map((step, index) => [step.step_index ?? index, step]));
}

function stepTools(step: Message): Message[] {
  return step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls) ? step.tool_calls : [];
}

function stepInput(args: Message = {}): Message {
  return Object.fromEntries(Object.entries(args).map(([key, value]) => {
    if (typeof value === 'string') {
      try { return [key, JSON.parse(value)]; } catch {}
    }
    return [key, value];
  }));
}

function systemMessage(step: Message): { sender: string; text: string } | undefined {
  if (step.type !== 'SYSTEM_MESSAGE' || step.status !== 'DONE' || typeof step.content !== 'string') return;
  const match = /<SYSTEM_MESSAGE>[\s\S]*?\bsender=(\S+)\s+[^\n]*?\bcontent=([\s\S]*)/.exec(step.content);
  if (match) return { sender: match[1]!, text: match[2]!.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, '').trim() };
}

function indexParentTools(calls: ParentCall[], steps: Map<number, Message>, main: string) {
  const wakeups = [...steps].flatMap(([index, step]) => {
    const message = systemMessage(step);
    return message ? [{ index, ...message }] : [];
  });
  const tasks = new Map<number, (typeof wakeups)[number]>();
  for (const [index, step] of steps) {
    if (step.status === 'DONE') continue;
    const task = step.type === 'GENERIC' && step.status === 'RUNNING' &&
      /^Tool is running as a background task with task id:\s*(\S+)/m.exec(step.content ?? '')?.[1];
    const wakeup = task && task.startsWith(main + '/task-') && wakeups.findLast(message =>
      message.index > index && message.sender === task && !/\bstill running\b/i.test(message.text));
    if (!wakeup) throw new Error('agy-transcript-step-not-done:' + step.status);
    tasks.set(index, wakeup);
  }
  for (const [index, step] of steps) {
    for (const [offset, tool] of stepTools(step).entries()) {
      const input = stepInput(tool.args);
      const call = calls.find(call => call.stepIndex === undefined && call.name === tool.name &&
        Object.entries(input).every(([key, value]) => call.input[key] === undefined || Bun.deepEquals(call.input[key], value)));
      if (!call) continue;
      call.stepIndex = index;
      if (call.name === 'invoke_subagent') continue;
      const resultIndex = index + offset + 1;
      const task = tasks.get(resultIndex);
      call.settledStepIndex = task?.index ?? index;
      if (call.name === 'run_command') {
        const result = steps.get(resultIndex);
        call.failed ||= commandFailed(result) || commandFailed(task?.text) ||
          (result?.type === 'GENERIC' && commandFailed(result.content));
      }
    }
  }
  return wakeups;
}

function childTools(bundle: AgySubagentBundle, calls: ParentCall[], main: string, wakeups: ReturnType<typeof indexParentTools>): SessionTool[] {
  if (!Array.isArray(bundle?.subagents) || !Array.isArray(bundle.messages)) throw new Error('agy-subagents-malformed');
  const spawns = calls.filter(call => call.name === 'invoke_subagent');
  const ids = new Set(bundle.subagents.map(child => child?.meta?.conversationId));
  if (ids.size !== bundle.subagents.length || [...ids].some(id => typeof id !== 'string' || !SAFE_CONVERSATION_ID.test(id))) {
    throw new Error('agy-subagent-id-invalid');
  }
  if (spawns.length !== ids.size) throw new Error('agy-subagent-count-mismatch');
  const inbox = new Map<string, string[]>();
  for (const raw of bundle.messages) {
    const sender = raw?.sender ?? raw?.senderConversationId;
    const recipient = raw?.recipient ?? raw?.recipientConversationId;
    const text = raw?.content ?? raw?.message ?? raw?.Message;
    if (typeof sender === 'string' && sender.startsWith(main + '/task-')) continue;
    if (!ids.has(sender) || (recipient !== undefined && recipient !== main) || typeof text !== 'string' || !text.trim()) {
      throw new Error('agy-inbox-invalid');
    }
    inbox.set(sender, [...inbox.get(sender) ?? [], text.trim()]);
  }
  const tools: SessionTool[] = [];
  const assigned = new Set<string>();
  for (const { meta, transcript } of bundle.subagents) {
    const { conversationId: id, state, subagentDescriptor: descriptor } = meta;
    const replies = inbox.get(id);
    if (!replies?.length) throw new Error('agy-child-reply-missing:' + id);
    if (!['SUBAGENT_STATE_COMPLETED', 'SUBAGENT_STATE_DONE', 'SUBAGENT_STATE_ALIVE'].includes(state)) throw new Error('agy-children-pending:' + id);
    const steps = indexedSteps(transcript ?? '', 'agy-child-transcript');
    if ([...steps.values()].some(step => step.status !== 'DONE')) throw new Error('agy-children-pending:' + id);
    const user = [...steps.values()].find(step => step.type === 'USER_INPUT');
    const opener = systemMessage(steps.values().next().value ?? {});
    const prompt = user ? String(user.content ?? '').replace(/^\s*<USER_REQUEST>|<\/USER_REQUEST>\s*$/g, '').trim()
      : opener?.sender === main ? opener.text : '';
    const matches = spawns.filter(({ id, input }) => !assigned.has(id) &&
      input.TypeName?.trim() === descriptor?.typeName?.trim() && input.Role?.trim() === descriptor?.role?.trim() && input.Prompt?.trim() === prompt);
    if (!prompt || !descriptor?.typeName || !descriptor.role || matches.length !== 1) throw new Error('agy-child-unmatched:' + id);
    const spawn = matches[0]!;
    assigned.add(spawn.id);
    const sent = new Set<string>();
    for (const [index, step] of steps) {
      for (const [offset, tool] of stepTools(step).entries()) {
        const input = stepInput(tool.args), result = steps.get(index + offset + 1);
        if (typeof tool.name !== 'string' || result?.type !== 'GENERIC' || typeof result.content !== 'string') {
          throw new Error('agy-child-tool-incomplete:' + id);
        }
        const failed = Boolean(result.is_error || result.error || commandFailed(result));
        tools.push({ name: tool.name, id: id + ':' + index + ':' + offset, input, parent: spawn.id, result: result.content, failed, stepIndex: index });
        if (tool.name !== 'send_message') continue;
        if ((input.Recipient ?? input.recipient) !== main) throw new Error('agy-child-wrong-recipient:' + id);
        const text = input.Message ?? input.message ?? input.content;
        if (failed || !result.content.trim() || typeof text !== 'string' || !text.trim()) throw new Error('agy-child-send-failed:' + id);
        sent.add(text.trim());
      }
    }
    if (replies.some(text => !sent.has(text))) throw new Error('agy-child-inbox-mismatch:' + id);
    spawn.result = replies.join('\n');
    spawn.settledStepIndex = wakeups.findLast(wakeup => wakeup.sender === id && wakeup.index > (spawn.stepIndex ?? -1) &&
      replies.some(text => wakeup.text.includes(text)))?.index;
  }
  return tools;
}

export function parseAgy(
  acpText: string, exitCode: number, started: number, pluginsJson: string, nativeTranscript: string, subagentsJson: string, promptText = '',
): SessionRecord {
  if (exitCode !== 0) throw new Error('exit:' + exitCode);
  const { main, calls } = acpTools(acpText);
  const steps = indexedSteps(nativeTranscript, 'agy-native-transcript');
  const wakeups = indexParentTools(calls, steps, main);
  const children = childTools(JSON.parse(subagentsJson), calls, main, wakeups);
  const { agents } = enabledPstack(pluginsJson);
  if (!Array.isArray(agents)) throw new Error('agy-plugin-agents-mismatch');
  const skills = new Set<string>();
  for (const { name, input, failed } of calls) {
    const path = input.Path ?? input.AbsolutePath ?? input.target_file;
    if (!failed && (name === 'read_file' || name === 'view_file') && typeof path === 'string' && path.endsWith('/SKILL.md')) {
      skills.add(dirname(resolve(path)));
    }
  }
  for (const step of steps.values()) {
    if (step.type !== 'USER_INPUT' || typeof step.content !== 'string') continue;
    const content = promptText ? step.content.replaceAll(promptText, '') : step.content;
    for (const match of content.matchAll(/<skill\b[^>]*\bpath="([^"]+\/SKILL\.md)"/g)) skills.add(dirname(resolve(match[1]!)));
  }
  const commands = calls.filter(call => call.name === 'run_command' && !call.failed && typeof call.input.CommandLine === 'string')
    .map(call => call.input.CommandLine as string);
  return { harness: 'agy', exitCode, started, sessionId: main, skills: [...skills], commands,
    tools: [...calls.map(({ status, ...call }) => call), ...children], context: [], agents };
}
