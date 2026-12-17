# Antigravity CLI (`agy`) parent

## Sub-features

`agy:dispatch` checks native routing for `inherit-parent` and `auto`, plus explicit runner routes for Antigravity CLI and Codex. `agy:setup` checks that `/setup-pstack` writes the run-owned `rules/pstack-models.md` and that a fresh session loads it automatically. Select them with `--feature agy:dispatch` or `--feature agy:setup`. Runtime ownership makes these features available for explicit selection. Automatic classification and `--self-test` do not select them.

## How to get to it (user POV)

Install the candidate plugin in Antigravity CLI and invoke `/poteto-mode` or `/setup-pstack`. Native Antigravity CLI plugins load hooks only from a root `hooks.json`, so pstack’s nested `hooks/hooks.json` does not run in `agy`.

## Driving it with verify-open-pstack

The verifier installs the candidate under `HOME=<home>/install` and checks `agy plugin list --json` for one enabled pstack plugin, the canonical install path, the exact version and tree hash, 66 unique skills, and the two plain agents `comment-sicko` and `poteto-agent`.

Each case starts a fresh detached `agy acp --gemini-dir <home>/install/.gemini --app-data-dir antigravity-cli --stdio` with real `HOME` for macOS Keychain authentication and run-owned `AGY_CONFIG_DIR`. The environment strips inherited `ANTIGRAVITY_*` variables and replaces any daily `AGY_CONFIG_DIR`. The separate top-level Antigravity runner lane uses the operator's login and writes its own headless session logs under `~/.gemini/antigravity-cli/`.

The ACP client runs `initialize`, `session/new`, `session/set_model` and `session/prompt`. The default is `gemini-4-neon-low` with an optional `PSTACK_VERIFY_AGY_MODEL` override. It decodes streaming UTF-8 and preserves permission request IDs. Each case's permission predicate selects `allow_once` or `reject_once` from the tool and its arguments. Doctor uses `initialize` and `session/new` because an unauthenticated `agy acp` can exit zero while returning an authentication error. Provider warning chunks, missing usage, invalid frames, wrong sessions, and denied, failed or pending tool calls invalidate results.

The verifier retains the ACP stream, parent native transcripts, child descriptors and transcripts, and inbox messages other than `read.json`. It matches child replies through `send_message` and the parent inbox. Native planner indices identify tool starts. Parent `SYSTEM_MESSAGE` steps identify background command completion and child wakeups.

## Headless

`agy:dispatch` prepares four distinct marker files. It checks the installed skill load, two model-inheriting `poteto-agent` children that read and return their markers, and two read-only runner calls with complete receipts and matching outputs. The explicit Antigravity receipt pins `--model gemini-4-neon-low` and carries no `--effort` flag. The alias lanes use no runner artifacts, and the parent does not read the markers directly.

`agy:setup` runs two cases. `configure` moves explicit model roles to `codex:gpt-6-luna@low`, keeps both aliases and every role's lane count, and checks that both a native and a Codex runner probe settle before the sheet write and that readback follows the write. The resulting sheet has one `always_on` header, the defaults marker, all nine roles, and the bounded Codex setting. `always-on` inserts a temporary UUID comment into that run-owned rule and starts a fresh session. With permissions limited to writing `always-on.txt` and updating steps, the session must return the UUID and the configured descriptor. The verifier removes the comment in cleanup.

Operator instruction files are checked before and after exercise and at final cleanup. See [the isolation contract](isolation.md#setup-boundary) for the paths and the publication gate.
