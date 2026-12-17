# Codex tool mapping for pstack

pstack skills retain Claude Code tool language (`Skill`, `Agent`, `AskUserQuestion`) in shared prose. On Codex the files are the same; only those tool names resolve differently. Model execution is not translated here. Read [`provider-dispatch.md`](provider-dispatch.md) for the parent-owned Claude/Codex/Grok/Antigravity CLI route table and provider-qualified descriptors. In a T3 Code session under either app, its [T3 host](provider-dispatch.md#t3-host) section routes each lane. This file's subagent, background, and wait mappings apply only to a lane it gives the standalone route. In a T3 session, the [T3 tools](provider-dispatch.md#t3-tools) table maps pull request, CI, scheduling, visual and browser actions to T3's tools.

## Harness config homes

Resolve the current parent's config home once: Claude Code uses nonempty `CLAUDE_CONFIG_DIR`, otherwise `$HOME/.claude`; Codex uses nonempty `CODEX_HOME`, otherwise `$HOME/.codex`; Grok uses nonempty `GROK_HOME`, otherwise `$HOME/.grok`; the standalone Antigravity CLI (`agy`) uses nonempty `AGY_CONFIG_DIR`, otherwise `$HOME/.gemini/config`. The equivalent quoted shell expressions are:

```bash
"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
"${CODEX_HOME:-$HOME/.codex}"
"${GROK_HOME:-$HOME/.grok}"
"${AGY_CONFIG_DIR:-$HOME/.gemini/config}"
```

Empty and unset variables both select the default. Preserve spaces in the resolved path by quoting shell file operands. In shared instructions, `<config-home>` means this resolved parent-specific directory, not literal text to write. Use that same home for setup's sheet and integration writes, snapshots, restoration, and readback.

### Antigravity CLI home and sheet

`AGY_CONFIG_DIR` is a pstack convention, not an `agy` relocation switch: setting it moves nothing. `agy` reads its configuration from `<root>/config`, where `<root>` is its `--gemini-dir` (default `$HOME/.gemini`). A nonempty value must name the config folder the running `agy` actually uses, which means the launcher started `agy` with `--gemini-dir <root>` and `AGY_CONFIG_DIR=<root>/config` together. Quote the path; it may contain spaces. If the active root cannot be established, or `AGY_CONFIG_DIR` and the launch disagree, stop and report both values; do not guess or fall back to the default.

The sheet is only `<config-home>/rules/pstack-models.md`. `agy` loads every rule in that folder into each new session, so the sheet needs no include, mirror, or edit to `GEMINI.md`, `AGENTS.md`, or `CLAUDE.md`, and pstack reads no other file as a model source. The file starts with exactly these bytes, then the sheet's `# pstack model configuration` title and `# defaults: 3` line:

```text
---
trigger: always_on
---

```

Strip only that metadata block before parsing roles, and emit it exactly once on write. Reject a missing closing delimiter, a duplicate or conflicting header, a second sheet, or an unreadable file. A headerless sheet with an otherwise valid body is repaired only by setup, after the operator confirms and the probes pass. Ordinary dispatch stops visibly on an invalid present sheet and uses role defaults only for missing rows or a missing file. A changed sheet loads in the next new session, not the current one.

The Claude integration is the one `@` import line in `<config-home>/CLAUDE.md` whose target's basename is `pstack-models.md`, regardless of its existing directory or path spelling. Select current state using [setup-pstack step 2](../../setup-pstack/SKILL.md#2-load-current-state). When `<config-home>` is the default home, render exactly the legacy line:

```text
@~/.claude/pstack-models.md
```

Only when `CLAUDE_CONFIG_DIR` redirects the home, render exactly `@./pstack-models.md`. This relative import resolves from the importing file's directory, where the sheet also lives, so the import line contains no config-directory characters. On a rerun, replace that one line in place, preserving all unrelated bytes. If zero matching import lines exist, append one. If more than one exists, stop and report inconsistent state before either write; do not append another import or guess which one to replace.

## Active transcripts

Reflect reads this conversation's transcript only after the parent verifies it. Metadata records can come before the first user message in either harness, so never assume the first JSONL record is the opening message.

**Claude Code.** Look only in the per-project directory that the system prompt names under `<config-home>/projects/<encoded-cwd>/`. Do not glob across `<config-home>/projects/`, because that reads private chats from unrelated workspaces. Three layouts exist in that directory: flat (`<id>.jsonl`), nested (`<id>/<id>.jsonl`), and subagent (`<parent>/subagents/<child>.jsonl`). Inspect at most ten candidates, newest first. Read each with a line limit of at most 500. Stop scanning a candidate at 500 records, 2 MiB in total, or a 256 KiB record. Take the candidate whose first actual user message is this conversation's opening prompt.

**Codex.** Run the read-only resolver with the parent's known chat ID. Substitute the absolute plugin root and the chat UUID:

```bash
"<plugin-root>/skills/poteto-mode/scripts/resolve-codex-transcript" "<chat-id>"
```

The resolver reads the [Codex config home](#harness-config-homes) and looks up that exact ID in the `threads` table of its `state_*.sqlite` index. It checks that the rollout is inside `<config-home>/sessions/` and belongs to that chat. It then scans at most 500 records, 2 MiB in total, or a 256 KiB record for the first user message, skipping injected AGENTS.md and environment context. On success it exits 0 and prints the chat ID, the rollout path, and the opening message's line, record type, character count, and SHA-256. It never prints message text. If it cannot verify the transcript, it exits 1 and prints an `unresolved` reason. Before passing the path, compare the character count and SHA-256 with this conversation's opening prompt. Do not search by chat title or by time.

**Antigravity CLI.** Use only this conversation's own record: `"$ANTIGRAVITY_APP_DATA_DIR/brain/$ANTIGRAVITY_CONVERSATION_ID/.system_generated/logs/transcript.jsonl"`, with both variables read from a `run_command` in this session, or the transcript path the session prompt names. Do not list or glob `brain/`, which holds other conversations and subagents. Records carry `step_index`, `type`, and `content`; the opening message is the first `USER_INPUT` record, whose `content` wraps the prompt in `<USER_REQUEST>`. Stop at 500 records, 2 MiB in total, or a 256 KiB record, and compare the opening message with this conversation's opening prompt before passing the path.

**Fallback.** If the chat ID, index, ownership, path, or opening prompt cannot be verified within these limits, pass a tight session digest instead. Keep it to at most 2,000 words and include only relevant decisions, corrections, evidence paths, and unresolved work. Do not widen transcript discovery to replace missing evidence.

## Reflect skill copies

Reflect never edits a skill inside the plugin cache, `<config-home>/plugins/cache/` in Claude Code and Codex, or the installed plugin under `<config-home>/plugins/` on Antigravity CLI. It copies the skill folder to one of these folders and edits the copy:

| Harness | Project | User |
| --- | --- | --- |
| Claude Code | `.claude/skills/<skill>/` | `<config-home>/skills/<skill>/` |
| Codex | `.agents/skills/<skill>/` | `$HOME/.agents/skills/<skill>/` |
| Grok | `.grok/skills/<skill>/` | `<config-home>/skills/<skill>/` |
| Antigravity CLI | `.agents/skills/<skill>/` | `<config-home>/skills/<skill>/` (manual user install only, if supported by this CLI) |

On Claude Code, Codex, and Grok, the copy registers under its plain name beside the plugin's `pstack:<skill>`, and does not replace it. In the copy, rewrite each relative link that leaves the skill folder, such as `../poteto-mode/`, to the absolute path of that folder in the installed plugin.

On Antigravity CLI, an agent edits only the project copy. Ask before widening a project request to the user scope. The user copy is the operator's manual install: report it as denied or unavailable, never write it with an agent, never use `$HOME/.agents/skills/` on this CLI, never route around a protected path through the shell, and never modify the installed plugin. When the copy and the plugin skill collide, tell them apart by displayed source and name, and stop on any ambiguity.

## Tool actions

| pstack / Claude action | Codex equivalent | Grok equivalent | Antigravity CLI equivalent |
|------------------------|------------------|-----------------|----------------------------|
| Read a file | `shell` (`cat`, `head`, `tail`) | `read_file` | `read_file` |
| Create / edit / delete a file | `apply_patch` | `search_replace` | `write_file`, `edit_file`; delete through `run_command` |
| Run a shell command | `shell` | `run_terminal_command` | `run_command` |
| Search file contents / find files | `shell` (`rg`, `grep`, `find`, `ls`) | `grep`, `list_dir` | `run_command` (`rg`, `grep`, `find`, `ls`) |
| Fetch a URL | `shell` with `curl` / `wget` | `web_fetch` | `run_command` with `curl` |
| Search the web | `web_search` | `web_search` | `search_web` |
| Invoke a skill (the `Skill` tool, `/command`) | Skills load natively. Follow the instructions presented. | Skills load natively. Follow the instructions presented. | Skills load natively; `read_file` the installed `SKILL.md` when asked to load one by name. |
| `paths` frontmatter scopes automatic loading | Claude Code only. On Codex, invoke `pstack:typescript-best-practices` by name. | Invoke `pstack:typescript-best-practices` by name. | Invoke `typescript-best-practices` by name. |
| Dispatch a subagent (the `Agent`/`Task` tool) | `spawn_agent` | `spawn_subagent` with `subagent_type: pstack:poteto-agent` | `invoke_subagent` with `TypeName: poteto-agent` |
| Dispatch N parallel subagents in one turn | N `spawn_agent` calls in one response | N `spawn_subagent` calls in one response | N `invoke_subagent` calls in one response |
| Wait for a subagent result | `wait_agent` | `get_command_or_subagent_output`, as [Waits on Grok](#waits-on-grok) says | Reactive wakeup, as [Waits on Antigravity](#waits-on-antigravity) says |
| Track tasks (the todolist / `TodoWrite`) | Use `update_plan` when exposed; otherwise keep a short checklist in the conversation. | `todo_write` | `update_steps` |
| Ask the human a fixed-choice question (`AskUserQuestion`) | Use a structured question tool when exposed; otherwise ask in plain text. | `ask_user_question` | `ask_question` |

The Antigravity CLI column is measured on `agy` 1.5.30 through its ACP server.

For predictable native subagent dispatch, enable stable multi-agent V2 in `<config-home>/config.toml`, using Codex's [config-home rule](#harness-config-homes):

```toml
[features.multi_agent_v2]
enabled = true
```

For larger panels, set `max_concurrent_threads_per_session` in the V2 table. The limit includes the root thread. Start a new Codex task after changing the setting.

Check that the current Codex tool surface exposes `spawn_agent` before a native lane. If it does not, the native lane is a named dropout. Independent external lanes still run, and the parent records the reduced provider count. Never collapse a panel into a sequential single-model pass.

## Subagent policy

poteto-mode's Subagents section sets the Claude-specific default `subagent_type: "poteto-agent"`. Claude Code waits follow [Waits on Claude Code](#waits-on-claude-code). On Codex:

- There is no `poteto-agent` subagent type. Route an ad-hoc subagent through poteto-mode's style by dispatching a `spawn_agent` whose instructions tell it to read the `poteto-mode` skill in full first.
- `spawn_agent` calls already run concurrently with your turn, so `run_in_background: true` has no separate flag. Issue the dispatch and continue.
- There is no `comment-sicko` subagent type either. The **no-comments** skill spawns it on Claude Code; on Codex dispatch a `spawn_agent` whose instructions tell it to read `agents/comment-sicko.md` in full first.
- On Grok, the pstack subagent types are `pstack:poteto-agent` and `pstack:comment-sicko`. The Grok manifest does not offer the `pstack-<family>-<effort>` Claude lane agents.
- On Antigravity CLI, the plugin's subagent types are `poteto-agent` and `comment-sicko`, passed as `invoke_subagent`'s `TypeName`. The Claude lane agents live outside `agents/`, so `agy` does not load them.
- A Claude Code native lane cannot start agents: each `claude-agents/pstack-*.md` lane disallows `Agent` and `Task`.
- Claude Code runs every subagent on this machine, so the **swarm** skill's workers and the fan-out playbooks (`autopilot-full`, `autopilot-stack`) isolate writers with worktrees. The same holds on Codex.
- Keep the rest of the policy unchanged. Pass file pointers not inlined context, give each worker its own worktree or branch when they write, review every subagent's diff yourself.

## Waits on Claude Code

- The main session launches long commands, such as the `watch-pr` watcher and the external launcher, and lane fan-outs with `run_in_background: true`. It keeps their handles and acts on completion notices. Babysit's main-session `/loop` still handles watcher progress verdicts that do not exit, such as `WAITING/merge-queue`.
- A subagent that needs a native lane's report before its next step dispatches the lane with `run_in_background: false` and reads the report from the `Agent` result. It puts independent dispatches in one message.
- A subagent cannot run `/loop`. On GitHub, it runs `watch-pr` in the foreground with Bash `timeout: 600000` and `--timeout 240`, and acts on the verdict. It runs the watcher again after a `TIMEOUT` exit (5), and after every push or verdict it acts on, as babysit step 6 says. On another forge, it follows that forge's commands in babysit step 6 instead. If Bash moved the watcher to the background, the subagent supervises that task and starts no second watcher.
- To wait on a background task it already started, such as an external lane, a subagent makes one foreground Bash call with `timeout: 600000` that returns within 540 seconds and checks for the task's final outcome. For a runner lane, the final outcome is a receipt that parses as JSON with a `status` field. The runner reserves the output and receipt files empty before the lane finishes, so an existing receipt file is not an outcome. If the task is still running, the subagent repeats the wait on the same task.
- A subagent with an outstanding result does not end its turn to wait for a notice, and does not poll an output file in short calls.
- These windows bound one observation call. They are never a lane or runner deadline, and never go to `pstack-runner --timeout`.
- Codex is unaffected: `spawn_agent` runs concurrently, `wait_agent` blocks, and exec sessions return a handle.

## Waits on Grok

- Background shell: `run_terminal_command` with `block_until_ms: 0` returns a task ID. Start the external launcher this way.
- Native lanes: `spawn_subagent` runs in the background and returns a subagent ID. Retain every task and subagent ID.
- Waiting: `get_command_or_subagent_output` with retained IDs and a positive `timeout_ms`. Grok clamps one wait to 1 hour and takes at most 20 IDs. If a lane is still running when the wait returns, wait again on the same ID. Never kill a lane because it runs long.
- Cancelling: `kill_command_or_subagent` with the retained ID, then read the runner lane's retained receipt.
- Writers: give a writer a prepared checkout with `cwd` and `isolation: none`. Use `isolation: worktree` only where the calling skill allows a checkout that Grok creates.
- MCP reaches native lanes only. Read-only on a native lane is advisory: add "Do not edit files." to its task and record it as advisory.
- Children are depth one and cannot spawn. A child returns any further delegation it needs to the parent.

## Waits on Antigravity

- Background shell: `run_command` with a short `WaitMsBeforeAsync` keeps the command running in the background (`BypassSandbox: true` when `pstack-runner` needs network or provider state outside the sandbox). Start the external launcher this way and retain its task ID. `NotificationTimeoutSeconds` only sends a still-running notice; it is never a lane deadline and never goes to `pstack-runner --timeout`.
- Native lanes: `invoke_subagent` returns at once; the child runs inside `agy` and reports back with `send_message`. Retain each child's conversation ID, role, and type.
- Waiting: `agy` wakes the parent when a background command finishes or a child reports, within the same turn. Start independent native and external lanes in one fan-out phase, then stop calling tools and wait until every expected child and command has settled. Never poll `manage_task`, `manage_subagents`, or an output file, and never kill a lane because it runs long.
- Cancelling: use `manage_task` (`Action: "kill"`, `TaskId`) for a background command or `manage_subagents` (`Action: "kill"`, `ConversationIds`) for a native child only on affirmative evidence that the lane should stop, then read any runner lane's retained receipt.
- Writers and read-only: pass a prepared worktree path in `Prompt` with `Workspace: "inherit"`. Use `Workspace: "share"` or `"branch"` only where the calling skill permits a harness-created checkout. Read-only on a native `poteto-agent` lane is advisory: add `"Do not edit files."` to its task and record it as advisory.
- Children are depth one for pstack. A child returns any further delegation it needs to the parent.

## Models and providers

Do not replace every configured entry with a Codex model. `/setup-pstack` writes portable descriptors, such as the [role defaults](model-catalog.md#role-defaults). In a Codex parent, only `codex:*` is native. Route Claude and Grok descriptors through the external launcher exactly as `provider-dispatch.md` specifies. In a Grok parent, only `inherit-parent` and `auto` use `spawn_subagent`. Every explicit descriptor, including every `grok:*` descriptor, uses the runner with `--parent grok`. In an Antigravity CLI parent, only `inherit-parent` and `auto` use `invoke_subagent`. Every explicit descriptor, including every `agy:*` descriptor, uses the runner with `--parent agy`. The runner still rejects a Claude provider from a Claude parent and a Codex provider from a Codex parent. The default panel runs one model from each of three providers and contains no older GPT or Claude substitute.

## Claude built-in skills pstack references

Some triggers name skills that ship with Claude Code, not pstack. They do not exist on Codex. Substitute the behavior:

| Claude built-in named in pstack | On Codex | On Antigravity CLI |
|---------------------------------|----------|--------------------|
| `run` (drive a CLI/TUI to see a change work) | Run the app yourself via `shell` and observe the real output. | Run the app through `run_command` and observe the real output. |
| `verify` (drive a UI to confirm a fix) | Drive the UI with whatever automation you have, or hand the user a concrete manual check. Do not claim done without observing the artifact. | Same as Codex. |
| `plugin-dev:skill-development` (Claude's SKILL.md authoring guidance) | Follow your platform's skill-authoring guidance; the `writing-skills` skill if present. Keep `name` + `description` frontmatter and progressive disclosure. | Same as Codex. |
| `loop` (recurring/self-paced re-invocation, used by `babysit`) | Codex has no `loop` skill. Re-run the step yourself on a cadence, or use a Codex scheduled task if available. In a T3 session, use `schedule_task` as [T3 tools](provider-dispatch.md#t3-tools) says. | Use the `schedule` tool for a recurring or one-time run. |

## Vendored scripts

`skills/poteto-mode/scripts/` ships the `watch-pr` PR watcher, `worktree-audit.sh`, and `runner/pstack-runner`. They are plain bun and bash, so they run the same on Codex; invoke them through `shell`. The external runner additionally needs the assigned provider's executable, such as `claude`, `codex`, `grok`, or `agy`, already authenticated. It rejects a Codex provider when Codex is the parent because that lane belongs on native `spawn_agent`. It rejects a Claude provider when Claude Code is the parent for the same reason. A Grok parent runs every explicit Grok descriptor through the runner, and an Antigravity CLI parent runs every explicit `agy` descriptor through it. The other scripts need `bun`, `gh` (or Origin's `origin` CLI where the playbook resolves it), and (for `worktree-audit.sh`) `jq` and `rg`. `worktree-audit.sh` reads Claude Code transcripts under `~/.claude/projects/`; point it at your runtime's transcript directory instead when you run it elsewhere.

## Instructions file

Where a pstack skill says "your instructions file", on Codex that is `AGENTS.md` (project root, plus `<config-home>/AGENTS.md` global). On Claude Code it is `CLAUDE.md` (project root, plus `<config-home>/CLAUDE.md` global). On Antigravity CLI it is the workspace's `AGENTS.md` or `GEMINI.md`, plus `<config-home>/GEMINI.md` global; never put the model sheet there. Resolve the global directory with the [config-home rule](#harness-config-homes).
