---
name: setup-pstack
description: Configure pstack's provider-qualified models, per-family requested effort, and parent-owned routes per role. Verifies the assigned native and external lanes before writing the override sheet. Use for /setup-pstack, "configure pstack models", or changing pstack's model choices.
---

# Setup pstack

Configure one portable model sheet for the current parent harness. Read [`provider-dispatch.md`](../poteto-mode/references/provider-dispatch.md) and the [model catalog](../poteto-mode/references/model-catalog.md) before probing or writing anything. The dispatch rules, descriptor grammar, and the catalog's model matrix, kept predecessors, and route table are the contract. Choose one requested effort per assigned matrix family. Do not add a second configuration file, a runtime resolver, or a weaker-model fallback.

Resolve `<config-home>` once using the [harness config-home rule](../poteto-mode/references/codex-tools.md#harness-config-homes). Use it for all current-state reads, writes, snapshots, restoration, and readback.

Claude Code writes `<config-home>/pstack-models.md` and loads it from `<config-home>/CLAUDE.md` using the import rule in step 8. When `<config-home>` is the default home, render exactly the legacy line:

```text
@~/.claude/pstack-models.md
```

Only when `CLAUDE_CONFIG_DIR` redirects the home, render exactly `@./pstack-models.md`, relative to the importing file's directory.

Codex writes `<config-home>/pstack-models.md`. Codex has no `@` include, so mirror the sheet's exact bytes inside one bounded block in `<config-home>/AGENTS.md` and retain the sheet as the editable source of truth:

```text
<!-- pstack:models:begin -->
<exact contents of the resolved model sheet>
<!-- pstack:models:end -->
```

Grok writes `<config-home>/rules/pstack-models.md`. Grok loads every Markdown file in that home rules directory, so the sheet needs no include line or mirror. On Grok, `<config-home>/pstack-models.md` in the steps below means this path.

The standalone Antigravity CLI (`agy`) writes `<config-home>/rules/pstack-models.md`, starting with the exact metadata header in [Antigravity CLI home and sheet](../poteto-mode/references/codex-tools.md#antigravity-cli-home-and-sheet). `agy` loads that rule into each new session, so it needs no integration and no instructions-file edit. On Antigravity CLI, `<config-home>/pstack-models.md` below means this path.

## Steps

### 1. Establish the parent

Use the harness and tool surface running this skill: Claude Code, Codex, T3 Code running one of them, Grok, or the standalone Antigravity CLI (`agy`, not an IDE agent). Environment markers may corroborate that top-level answer, but do not launch a child and ask it to detect where it came from. Record the parent because the same descriptor takes a different route in each harness. On T3, record the orchestration harness and the model runtime as [T3 host](../poteto-mode/references/provider-dispatch.md#t3-host) says. The runtime, Claude Code or Codex, selects `<config-home>`, the sheet, and the integration below. A Grok or Antigravity CLI parent selects its own.

### 2. Load current state

Inspect `<config-home>/pstack-models.md` and the existing integration: Claude's single model-sheet import, or Codex's single bounded block; Grok and Antigravity CLI have none (Antigravity CLI validates its metadata header per its sheet rules). Report missing targets and stop on unreadable, malformed, or ambiguous state. Use the sole surviving configuration, or the sheet when both agree; on Codex, the sheet is authoritative and the block recovers it when absent. If surviving configurations differ, show both sources and their differing assignments and require an explicit source choice before normalization or probing, without merging them. Use first-run defaults only when neither source is recoverable. Before matrix validation, normalize only versioned predecessors of the catalog's [rolling aliases](../poteto-mode/references/model-catalog.md#kept-predecessors-and-normalization). Match in this order: an exact model-matrix row, then a kept predecessor, then a rolling-alias revision. A model that is its own matrix row, such as a registered exact pin, is never migratable. Any other Claude model whose model component starts with a rolling alias's versioned-predecessor prefix and a digits-and-hyphens revision normalizes in memory to the alias, preserving the provider, effort, role, and lane order. Record each original and normalized descriptor for step 7; this migration needs no separate choice.

A line `<provider> writer sandbox: full-access` or `<provider> writer sandbox: bounded`, such as `codex writer sandbox: full-access`, is a setting, not a role; [Writer sandbox](../poteto-mode/references/provider-dispatch.md#writer-sandbox) says how a parent uses it. Set the setting lines aside before the role overlay, the retired-role rule, and descriptor validation, and carry them through steps 6 to 8, including the line of a provider that no role uses. A second line for one provider, a provider outside the [route table](../poteto-mode/references/model-catalog.md#routes), or another value is inconsistent state.

Overlay normalized rows on the catalog's [role defaults](../poteto-mode/references/model-catalog.md#role-defaults) and materialize missing rows on the next write. Duplicate role rows, bare host-native slugs, and unmatched versioned Claude models are inconsistent state; report and resolve before probing. A row outside the role defaults (such as `hardest tasks`, `how explorer`, `how explainer`, `why investigators, synthesizer`, `reflect tooling, judgment, divergent, synthesizer`, or `architect runners`) is from a retired role. Drop it and list it at confirmation. A [kept predecessor](../poteto-mode/references/model-catalog.md#kept-predecessors-and-normalization) is not inconsistent state. On a rerun, propose replacing every occurrence with its family's current model at the same effort, and ask. If declined, that family's model stays the kept predecessor for steps 3 to 7: probe it, render it, and write it unchanged. If the sheet is missing, seed from the role defaults.

`# defaults: 3` is a header comment, not a role. On a loaded sheet without it (after rolling-alias normalization):

- Replace each old-default row with its current [role default](../poteto-mode/references/model-catalog.md#role-defaults): `feature, refactoring` or `swarm workers` whose only lane is `grok:*`, and `arena runners`, `arena cross-judge pool`, or `interrogate reviewers` holding the old Opus, Sol, Grok panel in that order at any effort.
- Lower each remaining `@max` to its family's matrix Default effort, capped at `xhigh`.

Record every change for step 7. A sheet with `# defaults: 3` keeps every value.

A qualifying rerun loaded `# defaults: 3` and valid setting lines for every provider covered below, names no change, and needs no inconsistency or kept-predecessor choice. Validate in step 3; if clean, keep and print roles and efforts without asking in steps 2 and 4, and if every step 5 probe passes, print the step 7 table and write without step 7 confirmation. It still runs all validation, permission checks, snapshots, readback, and step 9 smoke.

Otherwise, ask whether to keep role assignments (default) or change named roles to any matrix family, `inherit-parent`, or `auto`; never offer a reset.

Ask once about a missing setting line for Codex, and for any external-runner writer provider whose Access modes cell lists `isolated-write-full-access` without `isolated-write`. For Codex, ask whether external-runner writers (not T3 writers) should use full-access, noting it allows browsers and dot-folders such as `.agents/` and removes all sandbox limits, including worktree confinement. For any other such provider, ask whether it may write at all, warning: "Nothing stops this provider from writing outside its worktree, including the main repository's shared Git state." Declining is the default. Record `<provider> writer sandbox: full-access` on a yes and `<provider> writer sandbox: bounded` on a decline so reruns do not ask again. The role defaults assign Gemini on Antigravity (`agy`) to writer roles in the catalog, and `agy` lists only `isolated-write-full-access`, so a first run asks about `agy writer sandbox` whenever any of those roles uses the external runner. On a decline, step 3 refuses only the writer roles that use `agy` through the external runner until each names another family or alias; writer roles routed through T3 need no setting line. When the line exists, keep it unless the operator names a change, and do not ask.

### 3. Parse per-family efforts

Read the catalog's model matrix and kept predecessors. Every non-alias role value must match `<provider>:<model>@<effort>`. Map it to exactly one matrix family by `(provider, model)`, matching a kept predecessor to its family, require its effort to appear in the Selectable efforts cell of that row or of the kept predecessor's row, and collect the effort. Reject `ultra` for every row whose Selectable efforts cell does not list it. `inherit-parent` and `auto` rows carry no family effort.

Lanes for these roles write files: `feature, refactoring`, `bug-fix`, `perf-issue`, and `hillclimb`, whose playbooks delegate with `isolated-write`; and `arena runners`, `interrogate reviewers` and `swarm workers`, which write to their own worktrees or output directories. Refuse any of those roles that takes the external runner route on a provider that cannot write: one whose Access modes cell in the [route table](../poteto-mode/references/model-catalog.md#routes) lists neither `isolated-write` nor `isolated-write-full-access`, or lists only `isolated-write-full-access` while its setting line from step 2 is missing or says `bounded`. Name the role and the provider, and say why. The runner refuses that provider's writer lane before launch, so the read-only probe in step 5 would pass and the role would fail at dispatch. Ask for another family or alias for that role, and do not probe or write until it changes. Every other role may use a read-only provider.

An unmatched provider/model, out-of-domain effort, or duplicate role is inconsistent state. Stop, show the conflicting rows verbatim, and ask for an explicit matrix family or alias replacement. If one or more families have mixed efforts, show every conflicting family and role row, then ask for one normalized effort per family from its Selectable efforts cell. Do not invent a precedence rule. Do not probe or write while any inconsistency is unresolved.

One distinct effort per family is the current value. A family with no non-alias occurrence is unassigned: do not ask for its effort, check its CLI, or probe it. A family that a step 2 role change newly assigns takes its matrix Default effort as the proposed value.

### 4. Collect one requested effort per family

Except on the qualifying rerun above, ask one effort question for each assigned family. Name each model, its current or proposed value, and the Selectable efforts from its matrix row. A family whose only selectable effort is `default` gets no effort question. Empty input keeps that value. On a first run, state the assigned families' matrix defaults before asking. On a rerun, state the parsed values without offering to reset customized role lanes.

### 5. Probe the requested pairs

Before any external CLI availability/authentication check or model probe, apply [Host and parent prerequisites](../poteto-mode/references/provider-dispatch.md#host-and-parent-prerequisites) in its order: resolve each family's route (on T3, from one `orchestrator_capabilities` snapshot), then before any external probe or write apply step 2's setting question and step 3's writer refusal to each writer role whose resolved route for its final model and effort is the external runner. Then check the effective access each standalone external family needs, and on blocked or **unknown** access offer only its two paths and stop until the operator picks one. If all chosen families are native, skip external checks; the final write check still applies. When access allows the selected external lanes, keep the routes and requested efforts unchanged. Never change sandbox settings or escalate permissions as part of setup.

Probe only the selected `provider:model@effort` pair of each assigned family. Run one probe per family in the role map, even when two families share a provider. Do not enumerate or offer older models as substitutes. A failed probe writes nothing: report the failing pair and provider, stop, and keep the active sheet plus parent integration bytes unchanged. A failed first run creates neither artifact.

Probe each family on the route the [route table](../poteto-mode/references/model-catalog.md#routes) gives it from this parent, with the mechanics in [Native lanes](../poteto-mode/references/provider-dispatch.md#native-lanes), [External lanes](../poteto-mode/references/provider-dispatch.md#external-lanes), and [T3 host](../poteto-mode/references/provider-dispatch.md#t3-host): one native one-turn probe, one `pstack-runner` call with `--parent` set to the parent running this skill, or one T3 `delegate_task` probe whose result record meets T3 host's completion rules. On Grok and Antigravity CLI, `inherit-parent` and `auto` take the native probe, every explicit descriptor takes the runner call, and the parent records any override that changes the native child's model. If a probe fails because the host cannot enforce a provider's sandbox, see Host and parent prerequisites and keep the active configuration unchanged.

Each probe is tiny, read-only, and returns a unique marker. For each family that an external writer role uses on a provider whose writer needs a `full-access` setting line, and only when that provider's setting line says `full-access`, also run one `isolated-write` probe in a disposable linked worktree, with `--writer-sandbox full-access`, that creates a small program and runs it; it passes only when the program's output file holds the expected marker. A login-status command alone proves credentials, not the model and effort. Record native, external, and T3 results separately. Never call the external launcher for a Claude or Codex parent's own provider.

Receipts and native transcripts prove the requested effort and the route; T3 result records prove only T3's launch configuration, and none proves a provider's hidden applied reasoning depth. There is no implicit timeout, weaker-model fallback, or second mutable configuration source. A failed native lane is not retried through the runner.

### 6. Render, preserving role families

Build the new sheet in memory. Do not write it yet.

- First run: start from the catalog's role defaults, with the step 2 role changes applied.
- Rerun: start from the normalized complete role map from step 2, with the step 2 role changes applied, preserving each loaded row's lane order and family (or alias) per lane.

Put the `# defaults: 3` line under the sheet's title, as the role defaults show, when the loaded sheet lacks it. Keep the setting lines from step 2 where the loaded sheet had them. Put a line that step 2 adds after the last role row and any earlier setting line.

Rewrite every matrix-family descriptor to `provider:model@<requested effort for that family>`, using each family's model chosen in step 2. Leave `inherit-parent` and `auto` unchanged. An effort-only rerun cannot change a role's family. Changing Grok's effort updates every Grok occurrence and does not move a Sol role onto Grok. Refuse an unqualified slug, an unavailable route, a model outside the model matrix and its kept predecessors, or a provider/model mismatch.

### 7. Confirm and commit

Show any rolling-alias migrations, dropped retired roles, and replaced old defaults or lowered `@max` efforts with original and new values. Then show the source read in step 2, destination `<config-home>/pstack-models.md`, this parent's route table (on T3, each family's step 5 route), every rendered role and descriptor, and the setting lines. Only explicit changes, documented normalization, and old-default migration may alter loaded assignments. Ask for confirmation unless a qualifying rerun's probes all passed.

`inherit-parent` and `auto` always validate, but note any panel diversity loss. Panel roles fan out one lane per entry; `arena cross-judge pool` runs one judge, trying entries off the parent's provider in order (`inherit-parent` and `auto` never judge). `swarm workers` is the default worker descriptor unless a race assigns another. Every non-alias role value must match `<provider>:<model>@<effort>` and have passed step 5.

After the operator confirms, or the qualifying rerun's probes all pass, render every artifact in memory and run one preflight over all targets before any write or directory creation: the parent's effective write permission for each actual destination (the sheet and parent integration, resolved through `<config-home>` and honoring writable roots such as `CODEX_HOME`; on Grok and Antigravity CLI, the sheet alone) and for each directory it would create. Native probes do not grant write permission. If any target is denied or unknown, stop with the target-specific explanation, leave every existing artifact byte-identical, and create nothing on a first run. Never test permission by writing, write only the allowed artifact, or request escalation. Then write the step 6 render with step 8's snapshot and readback procedure. Never paste the role defaults as the result; selected efforts and explicit role changes always replace their values.

### 8. Wire it in

Render the parent integration in memory before either write.

On Claude, the integration is the one `@` import line in `<config-home>/CLAUDE.md` whose target's basename is `pstack-models.md`, regardless of its existing directory or path spelling. When `<config-home>` is the default home, render exactly `@~/.claude/pstack-models.md`, preserving the legacy text. Only when `CLAUDE_CONFIG_DIR` redirects the home, render exactly `@./pstack-models.md`. This relative import resolves from the importing file's directory, where the sheet also lives, so the import line contains no config-directory characters. On a rerun, replace that one line in place, preserving all unrelated bytes. If zero matching import lines exist, append one. If more than one exists, stop and report inconsistent state before either write; do not append another import or guess which one to replace.

On Codex, the integration is the exact sheet bytes between one `<!-- pstack:models:begin -->` and `<!-- pstack:models:end -->` pair in `<config-home>/AGENTS.md`. Replace that whole bounded block on a rerun. Insert one block at the end on first run. If either marker is missing, duplicated, or reversed, stop and report inconsistent state instead of guessing a boundary.

On Grok and Antigravity CLI, there is no integration: snapshot, write, and read back the sheet alone. On Antigravity CLI, compare the readback, metadata header included.

Snapshot every target's current bytes, or its absence. Write the sheet and parent integration only after every requested pair passes and the operator confirms or the rerun qualifies. Read both targets back and compare them with the in-memory render. If either write or readback fails, restore every snapshot, removing a file whose snapshot recorded absence, and report the failure. An unchanged rerun must produce byte-identical sheet and integration content after normalization.

Do not copy the model sheet between harnesses without rerunning the parent-specific probes; route availability can differ even on the same host.

### 9. Behavioral smoke

Before declaring setup complete, run one small read-only mixed panel from this parent: every distinct chosen descriptor, distinct output/receipt paths, and an independent cross-judge. Launch Claude-native agents and every external process in the background with retained handles, then drain them. On Antigravity CLI, run it in a new session so the written sheet loads, and drain every child and command as [Waits on Antigravity](../poteto-mode/references/codex-tools.md#waits-on-antigravity) says. On T3, run each lane and the judge through the route step 5 gave its family. Verify the native transcript entries, every external receipt, and every T3 result record. A structural config check or unit test is not a substitute.

Report the sheet path, parent route table, requested-effort probe results, smoke results, and external elapsed/token/cost receipts. Re-running this skill re-probes and updates the same sheet. Do not claim the provider exposed hidden applied-effort observability.

### 10. Offer a verification skill (optional)

Check whether the project has a way to drive the real app for proof (a `verify-*` skill, or an existing harness). If not, offer once: "want a project-local verification skill, so agents can drive the app the way a user does and prove changes work? I can generate one with /create-verification-skill." On yes, invoke `/create-verification-skill` (resolves wherever pstack is installed: workspace, user, or plugin). On no, move on without pushing. On the qualifying rerun, mention this offer in one line instead of asking, and do not invoke the skill.

### 11. Offer a formal verification skill (optional)

Check whether the project already has a formal verification skill (a project skill that runs a model checker, a proof, or another verifier against the code). If not, offer once: "want a formal verification skill, so agents can prove a key property of your code holds in every case in scope, not only the cases tests reach? I can generate one with /create-formal-verification-skill." On yes, invoke `/create-formal-verification-skill` (resolves wherever pstack is installed: workspace, user, or plugin). On no, move on without pushing. On the qualifying rerun, mention this offer in one line instead of asking, and do not invoke the skill.
