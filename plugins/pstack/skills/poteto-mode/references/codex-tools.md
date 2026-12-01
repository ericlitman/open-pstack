# Codex tool mapping for pstack

pstack skills retain Claude Code tool language (`Skill`, `Agent`, `AskUserQuestion`) in shared prose. On Codex, Grok and OpenCode the files are the same; only those tool names resolve differently. Model execution is not translated here. Read [`provider-dispatch.md`](provider-dispatch.md) for the parent-owned Claude Code/Codex/Grok/OpenCode route table and provider-qualified descriptors. In a T3 Code session under any of those runtimes, its [T3 host](provider-dispatch.md#t3-host) section routes each lane. This file's subagent, background, and wait mappings apply only to a lane it gives the standalone route.

## Harness config homes

Resolve the current parent's config home once: Claude Code uses nonempty `CLAUDE_CONFIG_DIR`, otherwise `$HOME/.claude`; Codex uses nonempty `CODEX_HOME`, otherwise `$HOME/.codex`; Grok uses nonempty `GROK_HOME`, otherwise `$HOME/.grok`; OpenCode uses nonempty `OPENCODE_CONFIG_DIR`, otherwise nonempty `$XDG_CONFIG_HOME/opencode`, otherwise `$HOME/.config/opencode`. The equivalent quoted shell expressions are:

```bash
"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
"${CODEX_HOME:-$HOME/.codex}"
"${GROK_HOME:-$HOME/.grok}"
"${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
```

Empty and unset variables both select the default. Preserve spaces in the resolved path by quoting shell file operands. In shared instructions, `<config-home>` means this resolved parent-specific directory, not literal text to write. Use that same home for setup's sheet and integration writes, snapshots, restoration, and readback.

The Claude integration is the one `@` import line in `<config-home>/CLAUDE.md` whose target's basename is `pstack-models.md`, regardless of its existing directory or path spelling. Select current state using [setup-pstack step 2](../../setup-pstack/SKILL.md#2-load-current-state). When `<config-home>` is the default home, render exactly the legacy line:

```text
@~/.claude/pstack-models.md
```

Only when `CLAUDE_CONFIG_DIR` redirects the home, render exactly `@./pstack-models.md`. This relative import resolves from the importing file's directory, where the sheet also lives, so the import line contains no config-directory characters. On a rerun, replace that one line in place, preserving all unrelated bytes. If zero matching import lines exist, append one. If more than one exists, stop and report inconsistent state before either write; do not append another import or guess which one to replace.

Codex has no `@` include, so mirror the sheet's exact bytes inside one bounded block in `<config-home>/AGENTS.md` and retain the sheet as the editable source of truth. Grok writes `<config-home>/rules/pstack-models.md` and loads every Markdown file in that home rules directory. OpenCode writes `<config-home>/pstack-models.md`; the pstack OpenCode plugin appends that file to each model call's instructions, so it needs no `AGENTS.md` import or mirror. A malformed sheet is a visible stop in every harness, never a reason to use role defaults.

## Active transcripts

Reflect passes reviewers this conversation's transcript only after the parent verifies it. Metadata records can come before the first user message in every harness, so never assume the first JSONL record is the opening message.

**Claude Code.** Look only in the per-project directory that the system prompt names under `<config-home>/projects/<encoded-cwd>/`. Do not glob across `<config-home>/projects/`, because that reads private chats from unrelated workspaces. Three layouts exist in that directory: flat (`<id>.jsonl`), nested (`<id>/<id>.jsonl`), and subagent (`<parent>/subagents/<child>.jsonl`). Inspect at most ten candidates, newest first. Read each with a line limit of at most 500. Stop scanning a candidate at 500 records, 2 MiB in total, or a 256 KiB record. Take the candidate whose first actual user message is this conversation's opening prompt.

**Codex.** Run the read-only resolver with the parent's known chat ID. Substitute the absolute plugin root and the chat UUID:

```bash
"<plugin-root>/skills/poteto-mode/scripts/resolve-codex-transcript" "<chat-id>"
```

The resolver reads the [Codex config home](#harness-config-homes) and looks up that exact ID in the `threads` table of its `state_*.sqlite` index. It checks that the rollout is inside `<config-home>/sessions/` and belongs to that chat. It then scans at most 500 records, 2 MiB in total, or a 256 KiB record for the first user message, skipping injected AGENTS.md and environment context. On success it exits 0 and prints the chat ID, the rollout path, and the opening message's line, record type, character count, and SHA-256. It never prints message text. If it cannot verify the transcript, it exits 1 and prints an `unresolved` reason. Before passing the path, compare the character count and SHA-256 with this conversation's opening prompt. Do not search by chat title or by time.

**Grok.** Grok keeps `chat_history.jsonl`, `summary.json`, and `tool_definitions.json` under its per-session folder. Reflect may read the current session's `chat_history.jsonl` only after the parent confirms its session ID, cwd and opening message. Use the session's own folder; never scan every Grok session.

**OpenCode.** OpenCode keeps sessions in its local database, not in a portable per-session JSONL file, and its CLI exposes no transcript export. Do not read another session's database rows. Pass a tight session digest instead.

**Fallback.** If the chat ID, index, ownership, path, or opening prompt cannot be verified within these limits, pass a tight session digest instead. Keep it to at most 2,000 words and include only relevant decisions, corrections, evidence paths, and unresolved work. Do not widen transcript discovery to replace missing evidence.

## Reflect skill copies

Reflect never edits a skill inside the plugin cache, `<config-home>/plugins/cache/` in Claude Code and Codex, or the installed OpenCode package. It copies the skill folder to one of these folders and edits the copy:

| Harness | Project | User |
| --- | --- | --- |
| Claude Code | `.claude/skills/<skill>/` | `<config-home>/skills/<skill>/` |
| Codex | `.agents/skills/<skill>/` | `$HOME/.agents/skills/<skill>/` |
| Grok | `.grok/skills/<skill>/` | `<config-home>/skills/<skill>/` |
| OpenCode | `.opencode/skills/<skill>/` | `<config-home>/skills/<skill>/` |

The copy registers under its plain ID on OpenCode, where the project or user copy takes precedence over the plugin's registration for that ID, and under its plain name beside the plugin's `pstack:<skill>` on Claude Code and Codex, where it does not replace it. In the copy, rewrite each relative link that leaves the skill folder, such as `../poteto-mode/`, to the absolute path of that folder in the installed plugin.

## Tool actions

| pstack / Claude action | Codex equivalent | Grok equivalent | OpenCode equivalent |
|------------------------|------------------|-----------------|---------------------|
| Read a file | `shell` (`cat`, `head`, `tail`) | `read_file` | `read` |
| Create / edit / delete a file | `apply_patch` | `search_replace` | `write`, `edit` or `patch` |
| Run a shell command | `shell` | `run_terminal_command` | `shell` |
| Search file contents / find files | `shell` (`rg`, `grep`, `find`, `ls`) | `grep`, `list_dir` | `grep`, `glob` |
| Fetch a URL | `shell` with `curl` / `wget` | `web_fetch` | `webfetch` |
| Search the web | `web_search` | `web_search` | `websearch` |
| Invoke a skill (the `Skill` tool, `/command`) | Skills load natively. Follow the instructions presented. | Skills load natively. Follow the instructions presented. | Load the skill by ID with the `skill` tool, or mention `@<id>`. |
| `paths` frontmatter scopes automatic loading | Claude Code only. On Codex, invoke `pstack:typescript-best-practices` by name. | Invoke `pstack:typescript-best-practices` by name. | Invoke `typescript-best-practices` by ID. |
| Dispatch a subagent (the `Agent`/`Task` tool) | `spawn_agent` | `spawn_subagent` with `subagent_type: pstack:poteto-agent` | `subagent` with `agent: "poteto-agent"` |
| Dispatch N parallel subagents in one turn | N `spawn_agent` calls in one response | N `spawn_subagent` calls in one response | N `subagent` calls in one response, or `execute` with `Promise.allSettled` |
| Wait for a subagent result | `wait_agent` | `get_command_or_subagent_output`, as [Waits on Grok](#waits-on-grok) says | The parent receives a `<background-result>` message when it goes idle. Never poll. |
| Free a finished subagent slot | `close_agent` | None | None; subagents run at the configured depth. |
| Track tasks (the todolist / `TodoWrite`) | `update_plan` | `todo_write` | `todowrite`, when `experimental.todo` is on |
| Ask the human a fixed-choice question (`AskUserQuestion`) | Ask in plain text and let the user answer. Codex has no structured-choice tool. | `ask_user_question` | `question` |

OpenCode has no user-invocable flag. The pstack plugin maps both `disable-model-invocation: true` and `user-invocable: false` to `opencode/autoinvoke: false`. Hidden skills remain loadable by exact ID, which is how poteto-mode reaches a principle leaf.

On Codex, subagent dispatch needs `multi_agent` enabled. Add to `<config-home>/config.toml`, using Codex's [config-home rule](#harness-config-homes):

```toml
[features]
multi_agent = true
```

Without it, the native Codex lane is a named dropout. Independent external lanes still run, and the parent records the reduced provider count. Never collapse a panel into a sequential single-model pass.

OpenCode registers `poteto-agent` and `comment-sicko` through its pstack plugin. Subagents always run in the background and the parent receives a report when one goes idle, and again after each later round of work. `experimental.subagent_depth` defaults to `1`, so a child cannot start another child. Turn on `experimental.todo` for `todowrite`.

## Subagent policy

poteto-mode's Subagents section sets the Claude-specific default `subagent_type: "poteto-agent"`. Claude Code waits follow [Waits on Claude Code](#waits-on-claude-code). On Codex:

- There is no `poteto-agent` subagent type. Route an ad-hoc subagent through poteto-mode's style by dispatching a `spawn_agent` whose instructions tell it to read the `poteto-mode` skill in full first.
- `spawn_agent` calls already run concurrently with your turn, so `run_in_background: true` has no separate flag. Issue the dispatch and continue.
- There is no `comment-sicko` subagent type either. The **no-comments** skill spawns it on Claude Code; on Codex dispatch a `spawn_agent` whose instructions tell it to read `agents/comment-sicko.md` in full first.
- On Grok, the pstack subagent types are `pstack:poteto-agent` and `pstack:comment-sicko`. The Grok manifest does not offer the `pstack-<family>-<effort>` Claude lane agents.
- On OpenCode, the pstack subagent IDs are `poteto-agent` and `comment-sicko`. The plugin does not register the `pstack-<family>-<effort>` Claude lane agents.
- A Claude Code native lane cannot start agents: each `agents/pstack-*.md` lane disallows `Agent` and `Task`.
- Claude Code runs every subagent on this machine, so the **swarm** skill's workers and the fan-out playbooks (`orchestrate`, `autopilot-full`, `autopilot-stack`) isolate writers with worktrees. The same holds on Codex, Grok and OpenCode.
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

## Waits on OpenCode

- Background shell: `shell` with `background: true` returns immediately and notifies the session when it finishes. Start the external launcher this way and keep the notification, not a poll loop.
- Native lanes: `subagent` starts a child session and returns immediately with its `sessionID`. The parent gets a `<background-result kind="subagent">` message when the child goes idle, and again after each later round. Keep working, or end your turn and act on the notice. Do not sleep, poll, or duplicate the child's work.
- A subagent that must have the result before its next step runs the launcher in one foreground `shell` call with an explicit `timeout` in milliseconds, then repeats on `TIMEOUT`. The default foreground shell timeout is two minutes. These windows bound one observation call; they are never a lane or runner deadline.
- Continue or redirect a running child by calling `subagent` again with its `sessionID`. Never kill a healthy lane.
- Writers: give the child a prepared checkout or worktree path. A native lane's read-only access is advisory; use the runner when read-only must be enforced.
- Children are depth one by default and cannot spawn. The pstack plugin registers `poteto-agent` and `comment-sicko`; the `/pstack/poteto-mode` and `/pstack/setup-pstack` commands inject the skill body before the user's text.

## Waits on OpenCode

- Background shell: `shell` with `background: true` returns immediately and notifies the session when the command finishes. Start the external launcher this way and retain nothing to poll.
- Native lanes: `subagent` starts a child session and returns its `sessionID` immediately. The parent receives a `<background-result kind="subagent">` message when the child goes idle, and again after each later round. Keep working, or end your turn and act on the notice. Do not sleep, poll, or duplicate the child's work.
- Blocking a subagent: when a subagent must have the result before its next step, it runs the lane in one foreground `shell` call with an explicit `timeout` in milliseconds, then repeats on `TIMEOUT`. The default foreground shell timeout is two minutes; larger values are allowed. This is one observation window, never a lane deadline.
- Cancelling: `subagent` again with the same `sessionID` continues or redirects the child. Stop a `shell` task through the session's background-task controls; do not kill a healthy lane.
- Writers: OpenCode's `subagent` child runs in the parent's location and permission policy. Give it a prepared checkout or worktree path, and use `isolation: worktree` only where the calling skill allows a child checkout. A native lane's read-only access is advisory; use the runner when read-only must be enforced.
- MCP reaches native lanes. Children are depth one by default and cannot spawn.
- The pstack plugin also registers `/pstack/poteto-mode` and `/pstack/setup-pstack`; both inject the skill body and then the user's text. `@poteto-mode` attaches the skill without the command.

## Models and providers

Do not replace every configured entry with a Codex or OpenCode model. `/setup-pstack` writes portable descriptors, such as the [role defaults](model-catalog.md#role-defaults). In a Codex parent, only `codex:*` is native. Route Claude, Grok and the other external providers through the external launcher exactly as `provider-dispatch.md` specifies. In a Grok parent, only `inherit-parent` and `auto` use `spawn_subagent`. Every explicit descriptor, including every `grok:*` descriptor, uses the runner with `--parent grok`. In an OpenCode parent, only `inherit-parent` and `auto` use `subagent`. Every explicit descriptor, including every `opencode:*` descriptor, uses the runner with `--parent opencode`. The runner still rejects a Claude provider from a Claude parent and a Codex provider from a Codex parent. The default panel runs one model from each of three providers and contains no older GPT or Claude substitute.

## Claude built-in skills pstack references

Some triggers name skills that ship with Claude Code, not pstack. They do not exist on Codex, Grok or OpenCode. Substitute the behavior:

| Claude built-in named in pstack | On Codex | On OpenCode |
|---------------------------------|----------|-------------|
| `run` (drive a CLI/TUI to see a change work) | Run the app yourself via `shell` and observe the real output. | Run the app yourself with `shell` and observe the real output. |
| `verify` (drive a UI to confirm a fix) | Drive the UI with whatever automation you have, or hand the user a concrete manual check. Do not claim done without observing the artifact. | Drive the UI with the browser, a script, or a concrete manual check. Do not claim done without observing the artifact. |
| `plugin-dev:skill-development` (Claude's SKILL.md authoring guidance) | Follow your platform's skill-authoring guidance; the `writing-skills` skill if present. Keep `name` + `description` frontmatter and progressive disclosure. | Follow the `writing-for-agents` or platform guidance you have. Keep `name` + `description` frontmatter and progressive disclosure. |
| `loop` (recurring/self-paced re-invocation, used by `babysit`) | Codex has no `loop` skill. Re-run the step yourself on a cadence, or use a Codex scheduled task if available. | OpenCode has no `loop` skill. Re-run the step yourself on a cadence, or use an OpenCode automation if available. |

## Vendored scripts

`skills/poteto-mode/scripts/` ships the `watch-pr` PR watcher, `worktree-audit.sh`, and `runner/pstack-runner`. They are plain bun and bash, so they run the same on Codex, Grok and OpenCode; invoke them through `shell`. The external runner additionally needs the assigned `claude`, `codex`, `grok`, or `opencode` executable already authenticated. It rejects a Codex provider when Codex is the parent because that lane belongs on native `spawn_agent`. It rejects a Claude provider when Claude Code is the parent for the same reason. A Grok parent runs every explicit Grok descriptor through the runner; an OpenCode parent runs every explicit OpenCode descriptor through it. The other scripts need `bun`, `gh` (or Origin's `origin` CLI where the playbook resolves it), and (for `worktree-audit.sh`) `jq` and `rg`. `worktree-audit.sh` reads Claude Code transcripts under `~/.claude/projects/`; point it at your runtime's transcript directory instead when you run it elsewhere.

GitHub CLI (`gh`) runs through `shell` on Codex, Grok and OpenCode. The PR, issue and commit playbooks are shared, so an OpenCode session gets the same GitHub surface as Codex. pstack never invokes Bugbot; it only triages comments that already exist, and setup never calls it. pstack has no Slack integration; `.agents/triage-backlog.md` records GitHub Issues as this repository's tracker.

## Instructions file

Where a pstack skill says "your instructions file", on Codex and OpenCode that is `AGENTS.md` (project root, plus `<config-home>/AGENTS.md` global). On Claude Code it is `CLAUDE.md` (project root, plus `<config-home>/CLAUDE.md` global). OpenCode reads `CLAUDE.md` only in a directory with no `AGENTS.md`, and reads the global `~/.claude/CLAUDE.md` only when the global OpenCode `AGENTS.md` is absent. Resolve the global directory with the [config-home rule](#harness-config-homes).
