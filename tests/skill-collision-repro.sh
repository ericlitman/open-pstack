#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
fail=0

note() { printf '%s\n' "$*"; }

legacy_command_dir="$repo/plugins/pstack/commands"
if [ -e "$legacy_command_dir" ]; then
  note "FAIL: legacy command layer still exists: $legacy_command_dir"
  find "$legacy_command_dir" -mindepth 1 -print 2>/dev/null || true
  fail=1
else
  note "ok: native skills are the only user-facing workflow surface"
fi

bad_principle=""
for skill in "$repo"/plugins/pstack/skills/principle-*/SKILL.md; do
  if [ ! -f "$skill" ]; then
    bad_principle="no principle-* leaves found"$'\n'
    break
  fi
  front="$(sed -n '2,/^---$/p' "$skill")"
  printf '%s\n' "$front" | grep -q '^user-invocable: false$' || bad_principle="$bad_principle$skill (missing user-invocable: false)"$'\n'
  printf '%s\n' "$front" | grep -q '^disable-model-invocation: true$' && bad_principle="$bad_principle$skill (still carries disable-model-invocation)"$'\n'
done
if [ -n "$bad_principle" ]; then
  note "FAIL: principle-* leaves must be user-invocable: false and model-readable:"
  note "$bad_principle"
  fail=1
else
  note "ok: all principle-* leaves request user-hidden and remain model-readable"
fi

verof() { { grep -m1 '"version"' "$1" || true; } | sed -E 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/'; }
vc="$(verof "$repo/plugins/pstack/.claude-plugin/plugin.json")"
vx="$(verof "$repo/plugins/pstack/.codex-plugin/plugin.json")"
vg="$(verof "$repo/plugins/pstack/.grok-plugin/plugin.json")"
va="$(verof "$repo/plugins/pstack/.antigravity-plugin/plugin.json")"
vm="$(verof "$repo/.claude-plugin/marketplace.json")"
vu="$(sed -n 's/| open-pstack version | `\([^`]*\)` |/\1/p' "$repo/UPSTREAM.md")"
if [ -n "$vc" ] && [ "$vc" = "$vx" ] && [ "$vc" = "$vg" ] && [ "$vc" = "$va" ] && [ "$vc" = "$vm" ] && [ "$vc" = "$vu" ]; then
  note "ok: open-pstack version matches across UPSTREAM.md and the 5 manifests ($vc)"
else
  note "FAIL: open-pstack version differs: upstream=$vu claude-plugin=$vc codex-plugin=$vx grok-plugin=$vg antigravity-plugin=$va marketplace=$vm"
  fail=1
fi

rolling='fable|opus|sonnet'
legacy_model_pins="$(
  grep -REn \
    --include='*.md' --include='*.ts' --include='*.sh' \
    "claude:claude-($rolling)-[0-9]|^model: claude-($rolling)-[0-9]|--model claude-($rolling)-[0-9]" \
    "$repo/plugins/pstack" "$repo/tests" "$repo/README.md" "$repo/docs/reference.md" \
    2>/dev/null | grep -Ev '^[^:]*/skills/poteto-mode/scripts/runner/registry/models\.ts:[0-9]+:  \{ pair: "claude:claude-(fable|opus)-[0-9]+", family: "(fable|opus)" \},$' |
    sed -E 's/claude-opus-5-5([^0-9A-Za-z_.-]|$)/\1/g' |
    grep -E "claude:claude-($rolling)-[0-9]|:[0-9]+:model: claude-($rolling)-[0-9]|--model claude-($rolling)-[0-9]" || true
)"
if [ -n "$legacy_model_pins" ]; then
  note "FAIL: active Fable, Opus or Sonnet configuration still pins a model revision:"
  note "$legacy_model_pins"
  fail=1
else
  note "ok: active Fable, Opus and Sonnet configuration uses rolling aliases"
fi

setup="$repo/plugins/pstack/skills/setup-pstack/SKILL.md"

config_mapping="$repo/plugins/pstack/skills/poteto-mode/references/codex-tools.md"
config_home_bad=""
if sed 's|@~/.claude/pstack-models.md||g' "$setup" | grep -nE '~/(\.claude|\.codex)|\$HOME/(\.claude|\.codex)'; then
  config_home_bad="setup still names a literal default config path outside the legacy import"$'\n'
fi
for source in "$setup" "$config_mapping"; do
  grep -Fxq '@~/.claude/pstack-models.md' "$source" || config_home_bad="${config_home_bad}$source lacks the literal legacy default-home import"$'\n'
  for rule in \
    'When `<config-home>` is the default home, render exactly' \
    'Only when `CLAUDE_CONFIG_DIR` redirects the home' \
    'render exactly `@./pstack-models.md`' \
    'basename is `pstack-models.md`' \
    'On a rerun, replace that one line in place, preserving all unrelated bytes.' \
    'If zero matching import lines exist, append one.' \
    'If more than one exists, stop and report inconsistent state before either write'; do
    grep -Fq "$rule" "$source" || config_home_bad="${config_home_bad}$source lacks Claude import rule: $rule"$'\n'
  done
  if grep -nE 'backslash|space-escaped|absolute resolved' "$source"; then
    config_home_bad="${config_home_bad}$source still specifies absolute or escaped Claude imports"$'\n'
  fi
done
grep -Fq 'require an explicit source choice before normalization or probing' "$setup" || config_home_bad="${config_home_bad}setup does not require explicit source selection before normalization or probing"$'\n'
grep -Fq '[harness config-home rule](../poteto-mode/references/codex-tools.md#harness-config-homes)' "$setup" || config_home_bad="${config_home_bad}setup does not reference the canonical config-home rule"$'\n'
for expression in '"${CLAUDE_CONFIG_DIR:-$HOME/.claude}"' '"${CODEX_HOME:-$HOME/.codex}"' '"${AGY_CONFIG_DIR:-$HOME/.gemini/config}"'; do
  grep -Fxq "$expression" "$config_mapping" || config_home_bad="${config_home_bad}mapping lacks quoted nonempty/default resolution: $expression"$'\n'
done
grep -Fq '<config-home>/rules/pstack-models.md' "$config_mapping" || config_home_bad="${config_home_bad}mapping lacks Antigravity rules sheet path"$'\n'
grep -Fq 'trigger: always_on' "$config_mapping" || config_home_bad="${config_home_bad}mapping lacks Antigravity always_on frontmatter"$'\n'
grep -Fq '### 11. Offer a formal verification skill' "$setup" || config_home_bad="${config_home_bad}setup lost step 11 formal verification offer"$'\n'
for target in pstack-models.md CLAUDE.md AGENTS.md; do
  grep -Fq "<config-home>/$target" "$setup" || config_home_bad="${config_home_bad}setup does not resolve $target through config-home"$'\n'
done
if ! (
  unset CLAUDE_CONFIG_DIR CODEX_HOME AGY_CONFIG_DIR
  [ "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" = "$HOME/.claude" ] &&
  [ "${CODEX_HOME:-$HOME/.codex}" = "$HOME/.codex" ] &&
  [ "${AGY_CONFIG_DIR:-$HOME/.gemini/config}" = "$HOME/.gemini/config" ] || exit 1
  CLAUDE_CONFIG_DIR="" CODEX_HOME="" AGY_CONFIG_DIR=""
  [ "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" = "$HOME/.claude" ] &&
  [ "${CODEX_HOME:-$HOME/.codex}" = "$HOME/.codex" ] &&
  [ "${AGY_CONFIG_DIR:-$HOME/.gemini/config}" = "$HOME/.gemini/config" ] || exit 1
  CLAUDE_CONFIG_DIR="/tmp/pstack claude # config" CODEX_HOME="/tmp/pstack codex # config" AGY_CONFIG_DIR="/tmp/pstack agy # config"
  [ "${CLAUDE_CONFIG_DIR:-$HOME/.claude}" = "/tmp/pstack claude # config" ] &&
  [ "${CODEX_HOME:-$HOME/.codex}" = "/tmp/pstack codex # config" ] &&
  [ "${AGY_CONFIG_DIR:-$HOME/.gemini/config}" = "/tmp/pstack agy # config" ]
); then
  config_home_bad="${config_home_bad}unset, empty, or space-containing resolution changed"$'\n'
fi
if [ -n "$config_home_bad" ]; then
  note "FAIL: setup config-home port invariant regressed:"
  note "$config_home_bad"
  fail=1
else
  note "ok: setup config-home port invariant; unset/empty defaults and spaced overrides resolve without writes"
fi

plugin="$repo/plugins/pstack"

poteto_agent="$plugin/agents/poteto-agent.md"
poteto_agent_front="$(sed -n '2,/^---$/p' "$poteto_agent")"
poteto_preload_bad=""
if [ "$(printf '%s\n' "$poteto_agent_front" | grep -cx 'skills:' || true)" != "1" ]; then
  poteto_preload_bad="${poteto_agent} must declare one skills list"$'\n'
fi
if [ "$(printf '%s\n' "$poteto_agent_front" | grep -cx '  - pstack:poteto-mode' || true)" != "1" ]; then
  poteto_preload_bad="${poteto_preload_bad}${poteto_agent} must preload pstack:poteto-mode"$'\n'
fi
if [ -n "$poteto_preload_bad" ]; then
  note "FAIL: Claude poteto-agent does not preload poteto-mode:"
  note "$poteto_preload_bad"
  fail=1
else
  note "ok: Claude poteto-agent preloads poteto-mode"
fi

agy_pkg_bad=""
if [ -e "$plugin/hooks.json" ] || [ -L "$plugin/hooks.json" ]; then
  agy_pkg_bad="${agy_pkg_bad}unexpected root hooks.json present"$'\n'
fi
if [ ! -f "$plugin/hooks/hooks.json" ] || [ -L "$plugin/hooks/hooks.json" ]; then
  agy_pkg_bad="${agy_pkg_bad}missing regular hooks/hooks.json"$'\n'
fi
if ! bun -e '
import { readdirSync } from "node:fs";
import { join } from "node:path";
const plugin = process.argv[1]!;
for (const rel of [".claude-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
  const manifest = JSON.parse(await Bun.file(join(plugin, rel)).text());
  if (manifest.hooks !== undefined) {
    console.error(`${rel} declares hooks ${JSON.stringify(manifest.hooks)}; omit hooks for default discovery`);
    process.exit(1);
  }
}
const sharedAgents = readdirSync(join(plugin, "agents")).filter((name) => name.endsWith(".md")).sort();
if (JSON.stringify(sharedAgents) !== JSON.stringify(["comment-sicko.md", "poteto-agent.md"])) {
  console.error(`agents/ must contain only the two shared agents, found: ${sharedAgents.join(", ")}`);
  process.exit(1);
}
const skills = readdirSync(join(plugin, "skills")).sort();
for (const name of skills) {
  const path = join(plugin, "skills", name, "SKILL.md");
  const raw = await Bun.file(path).bytes();
  const text = new TextDecoder().decode(raw);
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  if (!match) {
    console.error(`malformed YAML frontmatter in ${path}`);
    process.exit(1);
  }
  const bodyBytes = raw.length - new TextEncoder().encode(match[0]).length;
  if (bodyBytes >= 24000) {
    console.error(`${path} body is ${bodyBytes} bytes (>= 24000 agy limit)`);
    process.exit(1);
  }
}
' "$plugin" 2>&1; then
  agy_pkg_bad="${agy_pkg_bad}Antigravity packaging or SKILL.md 24000-byte invariant failed"$'\n'
fi
if [ -n "$agy_pkg_bad" ]; then
  note "FAIL: Antigravity plugin packaging invariants:"
  note "$agy_pkg_bad"
  fail=1
else
  note "ok: Antigravity packaging invariants (no root hooks.json, default Claude and Codex hooks, 2 shared agents, all SKILL.md bodies < 24000 bytes)"
fi

canon="$plugin/skills/poteto-mode/references/bugbot-triage.md"
skill="$plugin/skills/babysit/SKILL.md"
playbook="$plugin/skills/poteto-mode/playbooks/babysit.md"
bugbot_skill_rel="../poteto-mode/references/bugbot-triage.md"
bugbot_playbook_rel="../references/bugbot-triage.md"
bugbot_bad=""
if [ ! -f "$canon" ]; then
  bugbot_bad="${bugbot_bad}canonical rubric missing: $canon"$'\n'
fi
skill_op="$(grep -F 'Review-bot comments (Bugbot and similar automation):' "$skill" || true)"
skill_n="$(printf '%s\n' "$skill_op" | awk 'NF { c++ } END { print c+0 }')"
if [ "$skill_n" != "1" ]; then
  bugbot_bad="${bugbot_bad}standalone babysit skill lost bugbot-triage operational line"$'\n'
else
  skill_dest="$(printf '%s\n' "$skill_op" | sed -n 's/.*](\([^)]*\)).*/\1/p')"
  if [ "$skill_dest" != "$bugbot_skill_rel" ]; then
    bugbot_bad="${bugbot_bad}standalone babysit Markdown destination is [$skill_dest], not [$bugbot_skill_rel]"$'\n'
  fi
  if ! printf '%s\n' "$skill_op" | grep -Fq 'classify as fix, dismiss, or ask'; then
    bugbot_bad="${bugbot_bad}standalone babysit lost fix/dismiss/ask classification"$'\n'
  fi
  if ! printf '%s\n' "$skill_op" | grep -Fq "Follow the rubric's Ask by default categories, including security, data, and high-severity findings."; then
    bugbot_bad="${bugbot_bad}standalone babysit lost ask-by-default escalation"$'\n'
  fi
fi
playbook_op="$(grep -E '^8\. \*\*Bugbot is triaged skeptically, always\.\*\*' "$playbook" || true)"
playbook_n="$(printf '%s\n' "$playbook_op" | awk 'NF { c++ } END { print c+0 }')"
if [ "$playbook_n" != "1" ]; then
  bugbot_bad="${bugbot_bad}poteto-mode babysit playbook lost step-8 Bugbot operational line"$'\n'
elif ! printf '%s\n' "$playbook_op" | grep -Fq "$bugbot_playbook_rel"; then
  bugbot_bad="${bugbot_bad}poteto-mode babysit playbook step 8 lost bugbot-triage binding ($bugbot_playbook_rel)"$'\n'
fi
copies="$(find "$plugin" -name 'bugbot-triage.md' ! -path '*/node_modules/*' -print 2>/dev/null || true)"
n="$(printf '%s\n' "$copies" | awk 'NF { c++ } END { print c+0 }')"
if [ "$n" != "1" ]; then
  bugbot_bad="${bugbot_bad}expected exactly 1 bugbot-triage.md under plugin, found $n"$'\n'
fi
if [ -n "$bugbot_bad" ]; then
  note "FAIL: babysit Bugbot binding on the packaged plugin"
  note "$bugbot_bad"
  fail=1
else
  note "ok: babysit Bugbot binding on the packaged plugin"
fi

forge_neutral_files=(
  "$plugin/skills/poteto-mode/playbooks/shipping.md"
  "$plugin/skills/poteto-mode/playbooks/babysit.md"
  "$plugin/skills/poteto-mode/playbooks/autopilot-full.md"
  "$plugin/skills/poteto-mode/playbooks/autopilot-stack.md"
  "$plugin/skills/poteto-mode/playbooks/opening-a-pr.md"
  "$plugin/skills/poteto-mode/playbooks/multi-phase-plan.md"
  "$plugin/skills/poteto-mode/references/bugbot-triage.md"
)
graphite_commands="$(grep -En 'gt (submit|track|restack|sync|merge|ls)' "${forge_neutral_files[@]}" || true)"
if [ -n "$graphite_commands" ]; then
  note "FAIL: forge-neutral stack playbooks still name Graphite commands:"
  note "$graphite_commands"
  fail=1
else
  note "ok: forge-neutral stack playbooks name no Graphite command"
fi

unsafe_shell_templates="$(perl -ne 'while (/`((?:git|gh|origin|skills\/poteto-mode\/scripts\/watch-pr\/watch-pr)[^`]*)`/g) { my $command = $1; print "$command\n" if $command =~ /<[^>]+>/ }' "${forge_neutral_files[@]}" | sort -u)"
if [ -n "$unsafe_shell_templates" ]; then
  note "FAIL: executable shell templates paste placeholder text into commands:"
  note "$unsafe_shell_templates"
  fail=1
else
  note "ok: forge-derived values stay quoted shell data"
fi

shipping="$plugin/skills/poteto-mode/playbooks/shipping.md"
autopilot_full="$plugin/skills/poteto-mode/playbooks/autopilot-full.md"
autopilot_stack="$plugin/skills/poteto-mode/playbooks/autopilot-stack.md"
opening_a_pr="$plugin/skills/poteto-mode/playbooks/opening-a-pr.md"
multi_phase_plan="$plugin/skills/poteto-mode/playbooks/multi-phase-plan.md"
shipping_safety_bad=""
grep -Fq 'watch-pr --owner "$base_owner" --repo "$base_name" --pr "$pr"' "$playbook" || shipping_safety_bad="${shipping_safety_bad}Babysit watcher does not pin the base repository and PR number"$'\n'
grep -Fq -- '--disable-auto' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not disarm pre-existing auto-merge"$'\n'
grep -Fq 'Before launching any verifier' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not disarm the frozen queue before independent verification"$'\n'
shipping_disarm_order="$(awk '/^2\. / { disarm = index($0, "Before launching any verifier"); verify = index($0, "One subagent per PR"); if (disarm == 0 || verify == 0 || disarm >= verify) print $0 }' "$shipping")"
if [ -n "$shipping_disarm_order" ]; then
  shipping_safety_bad="${shipping_safety_bad}Shipping does not confirm the frozen queue unarmed before launching verifiers"$'\n'
fi
grep -Fq 'current bottom and every descendant' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not disarm the frontier and descendants before mutation"$'\n'
grep -Fq 'Stop before any rebase, force-push, retarget, arm, or merge' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping can mutate the frontier before every merge request is confirmed off"$'\n'
grep -Fq 'skills/poteto-mode/scripts/watch-pr/watch-pr' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not use the installed-plugin watcher path"$'\n'
grep -Fq -- '--owner "$base_owner" --repo "$base_name"' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not pin the GitHub watcher to the base repository"$'\n'
grep -Fq -- '--force-with-lease="refs/heads/$branch:$captured_sha"' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not bind rewritten branch pushes to the captured SHA"$'\n'
grep -Fq 'git merge-base --is-ancestor "$landing_base_sha" "refs/heads/$branch"' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not prove its recorded patch base is an ancestor before rebasing"$'\n'
grep -Fq 'git rebase --onto "$trunk_tip" "$landing_base_sha" -- "$branch"' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not drop a squash-merged parent with an option-safe onto rebase"$'\n'
grep -Fq 'return to step 5 and merge it' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not merge after an unarmed frontier becomes ready"$'\n'
grep -Fq 'any terminal, non-passing conclusion, regardless of whether auto-merge or a merge-queue entry is pending' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping lets pending merge state hide a terminal required-check failure"$'\n'
grep -Fq '`UNSTABLE` is not a failure by itself' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping treats advisory or pending status as a terminal failure"$'\n'
grep -Fq "return to step 4's guarded rebase and step 3's re-verification" "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not recover an armed stale or conflicted frontier"$'\n'
if grep -Fq 'origin pr merge "$pr" --squash' "$shipping"; then
  shipping_safety_bad="${shipping_safety_bad}Shipping passes GitHub's unsupported squash flag to Origin"$'\n'
fi
grep -Fq '<verdict-sha>' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not preserve the independent verdict head"$'\n'
grep -Fq 'set `<landing-sha>` to `<current-head>`' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not capture the post-rewrite landing head"$'\n'
grep -Fq 'require the local branch tip to match it' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping compares or merges a published head that the local patch calculation did not inspect"$'\n'
if grep -Fq '<verified-sha>' "$shipping"; then
  shipping_safety_bad="${shipping_safety_bad}Shipping still conflates the verdict head with the current landing head"$'\n'
fi
grep -Fq '`gh pr merge "$pr" --squash --match-head-commit "$landing_sha" --repo "$base_repo"`' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not bind an immediate GitHub merge to the current landing head and base repository"$'\n'
grep -Fq '`gh pr merge "$pr" --squash --auto --match-head-commit "$landing_sha" --repo "$base_repo"`' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not bind GitHub auto-merge setup to the current landing head and base repository"$'\n'
grep -Fq 'required, SHA-scoped verification check for the independent verdict' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping allows armed auto-merge to outlive its independent verdict"$'\n'
grep -Fq -- '--json headRefOid,baseRefName,state,mergedAt,mergeStateStatus,statusCheckRollup,autoMergeRequest' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not observe the head SHA and base branch while watching"$'\n'
grep -Fq 'On any head or base change' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not invalidate an armed merge after a head or base change"$'\n'
shipping_step_2="$(grep -E '^2\. ' "$shipping" || true)"
shipping_step_4="$(grep -E '^4\. ' "$shipping" || true)"
shipping_step_5="$(grep -E '^5\. ' "$shipping" || true)"
shipping_step_8="$(grep -E '^8\. ' "$shipping" || true)"
printf '%s\n' "$shipping_step_2" | grep -Fq '`mergeQueueEntry`' || shipping_safety_bad="${shipping_safety_bad}Shipping does not inspect GitHub merge-queue state before verification"$'\n'
printf '%s\n' "$shipping_step_2" | grep -Fq '`dequeuePullRequest`' || shipping_safety_bad="${shipping_safety_bad}Shipping does not dequeue GitHub merge-queue entries before verification"$'\n'
printf '%s\n' "$shipping_step_2" | grep -Fq 'both `autoMergeRequest` and `mergeQueueEntry` are null' || shipping_safety_bad="${shipping_safety_bad}Shipping treats a null auto-merge request as fully disarmed"$'\n'
printf '%s\n' "$shipping_step_4" | grep -Fq '`mergeQueueEntry`' || shipping_safety_bad="${shipping_safety_bad}Shipping does not dequeue the frontier and descendants before mutation"$'\n'
printf '%s\n' "$shipping_step_4" | grep -Fq 'Re-read `baseRefName` after any retarget and require it to equal `<trunk>`' || shipping_safety_bad="${shipping_safety_bad}Shipping does not verify the destination after retargeting"$'\n'
printf '%s\n' "$shipping_step_4" | grep -Fq 'Record `<trunk>` as `<landing-base-ref>`' || shipping_safety_bad="${shipping_safety_bad}Shipping conflates the destination branch with the patch-base commit"$'\n'
printf '%s\n' "$shipping_step_5" | grep -Fq '`baseRefName` equals `<trunk>`' || shipping_safety_bad="${shipping_safety_bad}Shipping does not require the intended destination immediately before merge"$'\n'
printf '%s\n' "$shipping_step_5" | grep -Fq 'GitHub has no server-enforced expected-base precondition' || shipping_safety_bad="${shipping_safety_bad}Shipping does not state the GitHub base-guard limitation"$'\n'
printf '%s\n' "$shipping_step_5" | grep -Fq 'Run the GitHub merge immediately after the matching preflight' || shipping_safety_bad="${shipping_safety_bad}Shipping cannot execute its required GitHub merge after checking the destination"$'\n'
printf '%s\n' "$shipping_step_8" | grep -Fq '`baseRefName`' || shipping_safety_bad="${shipping_safety_bad}Shipping does not monitor the destination branch during landing"$'\n'
printf '%s\n' "$shipping_step_8" | grep -Fq '`mergeQueueEntry`' || shipping_safety_bad="${shipping_safety_bad}Shipping does not monitor native merge-queue state during landing"$'\n'
github_pr_commands="$(grep -Eho '`gh pr (create|edit|view|ready|merge|checks)[^`]*`' "${forge_neutral_files[@]}" || true)"
github_pr_unscoped="$(printf '%s\n' "$github_pr_commands" | grep -Fv -- '--repo "$base_repo"' || true)"
if [ -n "$github_pr_unscoped" ]; then
  shipping_safety_bad="${shipping_safety_bad}GitHub PR commands do not all name the canonical base repository: ${github_pr_unscoped}"$'\n'
fi
for remote_file in "$shipping" "$autopilot_full"; do
  grep -Fq '<head-remote>' "$remote_file" || shipping_safety_bad="${shipping_safety_bad}${remote_file} does not resolve the head push remote independently"$'\n'
  grep -Fq '<head-url>' "$remote_file" || shipping_safety_bad="${shipping_safety_bad}${remote_file} does not bind its remote read to the head push repository"$'\n'
  grep -Fq '<base-remote>' "$remote_file" || shipping_safety_bad="${shipping_safety_bad}${remote_file} does not resolve the base fetch remote independently"$'\n'
  grep -Fq 'git ls-remote -- "$head_url" "refs/heads/$branch"' "$remote_file" || shipping_safety_bad="${shipping_safety_bad}${remote_file} does not read the published SHA from the head push repository"$'\n'
  grep -Fq '"$head_url" "HEAD:refs/heads/$branch"' "$remote_file" || shipping_safety_bad="${shipping_safety_bad}${remote_file} does not publish to the exact head URL whose SHA it captured"$'\n'
  if grep -Fq '<git-remote>' "$remote_file"; then
    shipping_safety_bad="${shipping_safety_bad}${remote_file} still couples base fetches and head pushes through one legacy placeholder"$'\n'
  fi
  if grep -Eq 'git (ls-remote|push)[^`]*[[:space:]]origin([[:space:]]|`)' "$remote_file"; then
    shipping_safety_bad="${shipping_safety_bad}${remote_file} hard-codes origin for a guarded Git operation"$'\n'
  fi
done
grep -Fq 'Fetch current trunk through `<base-remote>`' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping does not fetch trunk from the base repository"$'\n'
if [ "$(grep -Fc 'through `<base-remote>`' "$shipping")" -lt 2 ]; then
  shipping_safety_bad="${shipping_safety_bad}Shipping does not keep using the base repository after the first merge"$'\n'
fi
grep -Fq 'Fetch another stack branch directly through `<head-url>`' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not fetch a fork parent through the head push repository URL"$'\n'
if grep -Fq '<parent-remote>' "$autopilot_full"; then
  shipping_safety_bad="${shipping_safety_bad}Autopilot-full still fetches a parent through a remote name whose fetch and push repositories can differ"$'\n'
fi
grep -Fq 'Keep the local child branch rebased onto its parent' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not retain local parent ancestry for fork heads"$'\n'
grep -Fq 'create or retarget every PR against `<trunk>` in the base repository' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full tries to use a fork-only branch as a PR base"$'\n'
grep -Fq 'never infer stack order from their equal base branches' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not preserve explicit fork stack order"$'\n'
grep -Fq 'record the fetched parent tip as `<target-tip>` in the flow above' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not move only child commits when a parent tip changes"$'\n'
grep -Fq "Shipping step 4's disarm-and-confirm rule to that child and every descendant" "$opening_a_pr" || shipping_safety_bad="${shipping_safety_bad}Opening a PR can rewrite or retarget an armed existing stack"$'\n'
grep -Fq 'If repository instructions require a draft until named evidence exists' "$opening_a_pr" || shipping_safety_bad="${shipping_safety_bad}Opening a PR ignores repository-required draft evidence gates"$'\n'
grep -Fq 'Create every fork PR' "$opening_a_pr" || shipping_safety_bad="${shipping_safety_bad}Opening a PR does not bind a root fork PR to its explicit head repository"$'\n'
grep -Fq 'A fork child PR targets trunk while retaining local parent ancestry' "$multi_phase_plan" || shipping_safety_bad="${shipping_safety_bad}Multi-phase plan does not model fork stack PR bases"$'\n'
for fork_file in "$autopilot_full" "$opening_a_pr" "$multi_phase_plan"; do
  grep -Fq 'gh api --method POST "repos/$base_repo/pulls"' "$fork_file" || shipping_safety_bad="${shipping_safety_bad}${fork_file} does not create fork PRs through the organization-capable GitHub API"$'\n'
  grep -Fq -- '-f "head_repo=$head_name"' "$fork_file" || shipping_safety_bad="${shipping_safety_bad}${fork_file} does not identify the validated fork repository"$'\n'
done
grep -Fq 'Rebase each unmerged stack child onto its parent' "$multi_phase_plan" || shipping_safety_bad="${shipping_safety_bad}Multi-phase plan flattens unmerged stack children onto trunk"$'\n'
grep -Fq 'An appended stack child keeps its recorded parent tip until that parent lands' "$multi_phase_plan" || shipping_safety_bad="${shipping_safety_bad}Multi-phase plan rebases an unmerged stack child onto trunk before delivery"$'\n'
grep -Fq 'For fork heads, take the order from the verified local parent ancestry' "$shipping" || shipping_safety_bad="${shipping_safety_bad}Shipping tries to infer a fork stack from shared trunk bases"$'\n'
grep -Fq 'Run the Autopilot-full playbook, but do not merge.' "$autopilot_stack" || shipping_safety_bad="${shipping_safety_bad}Autopilot-stack can merge"$'\n'
grep -Fq "After the handoff, nobody pushes without the operator's go." "$autopilot_stack" || shipping_safety_bad="${shipping_safety_bad}Autopilot-stack can push after the handoff"$'\n'
grep -Fq -- '--force-with-lease="refs/heads/$branch:$captured_sha"' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not bind its post-rebase push to the captured SHA"$'\n'
grep -Fq 'Record the selected exact commit as `<target-tip>`' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not record the exact rebase target"$'\n'
grep -Fq 'git rebase --onto "$target_tip" "$current_base_sha" -- "$branch"' "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not isolate its own commits when changing the rebase target"$'\n'
grep -Fq 'git fetch -- "$head_url" "refs/heads/$branch"' "$opening_a_pr" || shipping_safety_bad="${shipping_safety_bad}Opening a PR does not refresh a fork head through its push repository URL"$'\n'
grep -Fq 'resolve and validate `<head-url>` through Shipping step 1, capture it as `head_url`' "$opening_a_pr" || shipping_safety_bad="${shipping_safety_bad}Opening a PR does not resolve its head URL before a shared-worktree refresh"$'\n'
grep -Fq 'git fetch -- "$head_url" "refs/heads/$head_branch"' "$multi_phase_plan" || shipping_safety_bad="${shipping_safety_bad}Multi-phase plan does not fetch a live-lane head through its push repository URL"$'\n'
grep -Fq 'Resolve and validate `<head-url>` through Shipping step 1 and capture it as `head_url` for the live-lane fetch' "$multi_phase_plan" || shipping_safety_bad="${shipping_safety_bad}Multi-phase plan does not resolve its head URL before a live-lane fetch"$'\n'
autopilot_full_rewrite_order="$(awk '/^2\. / { step = 1 } /^3\. / { step = 0 } step { text = text $0 "\n" } END { capture = index(text, "git ls-remote"); rebase = index(text, "git rebase --onto"); if (capture == 0 || rebase == 0 || capture >= rebase) print "step 2" }' "$autopilot_full")"
if [ -n "$autopilot_full_rewrite_order" ]; then
  shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not capture the published head before rebasing"$'\n'
fi
grep -Fq "Shipping step 4's disarm-and-confirm rule" "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full can rewrite an armed pull request"$'\n'
grep -Fq "Shipping step 5's server-enforced expected-head flow" "$autopilot_full" || shipping_safety_bad="${shipping_safety_bad}Autopilot-full does not bind owner merges to the current landing SHA"$'\n'
grep -Fq 'through the stacked-owner rule in Autopilot-full step 2' "$autopilot_stack" || shipping_safety_bad="${shipping_safety_bad}Autopilot-stack restacks outside Autopilot-full's guarded push flow"$'\n'
if [ -n "$shipping_safety_bad" ]; then
  note "FAIL: forge-neutral landing safety rules regressed:"
  note "$shipping_safety_bad"
  fail=1
else
  note "ok: forge-neutral landing keeps head/base, auto-merge/queue, split-remote, fork-stack, rebase-push, and watch safety rules"
fi

excluded_skill="$plugin/skills/make-bot-ui"
if [ -e "$excluded_skill" ]; then
  note "FAIL: excluded upstream skill exists: $excluded_skill"
  fail=1
else
  note "ok: excluded upstream skills stay absent"
fi

routed_model_skills=(how why unslop typescript-best-practices create-formal-verification-skill)
routed_model_bad=""
for name in "${routed_model_skills[@]}"; do
  routed_skill="$plugin/skills/$name/SKILL.md"
  front="$(sed -n '2,/^---$/p' "$routed_skill")"
  if printf '%s\n' "$front" | grep -q '^disable-model-invocation: true$'; then
    routed_model_bad="${routed_model_bad}${routed_skill}"$'\n'
  fi
done
if [ -n "$routed_model_bad" ]; then
  note "FAIL: skills routed by name must stay model-invocable:"
  note "$routed_model_bad"
  fail=1
else
  note "ok: routed skills stay model-invocable"
fi

codex_manifest="$plugin/.codex-plugin/plugin.json"
logo_path="$(sed -n 's/^[[:space:]]*"logo":[[:space:]]*"\([^"]*\)".*/\1/p' "$codex_manifest")"
logo_bad=""
case "$logo_path" in
  "") logo_bad="interface.logo is missing from $codex_manifest" ;;
  /*) logo_bad="interface.logo must be plugin-relative: $logo_path" ;;
esac
logo_rel="${logo_path#./}"
case "/$logo_rel/" in
  */../*) logo_bad="interface.logo escapes the plugin root: $logo_path" ;;
esac
if [ -z "$logo_bad" ] && { [ ! -f "$plugin/$logo_rel" ] || [ -L "$plugin/$logo_rel" ]; }; then
  logo_bad="interface.logo does not name a regular file under the plugin root: $logo_path"
fi
if [ -n "$logo_bad" ]; then
  note "FAIL: codex logo path does not resolve"
  note "$logo_bad"
  fail=1
else
  note "ok: codex logo path resolves"
fi

verification="$repo/.claude/skills/verify-open-pstack"
verification_bad=""
if [ ! -L "$repo/.agents/skills/verify-open-pstack" ] ||
   [ "$(readlink "$repo/.agents/skills/verify-open-pstack" 2>/dev/null || true)" != "../../.claude/skills/verify-open-pstack" ]; then
  verification_bad="Codex must link to the canonical Claude project skill"
fi
for section in Launch Doctor Drive Evidence Cleanup Helpers; do
  grep -q "^## $section$" "$verification/SKILL.md" || verification_bad="$verification_bad missing $section;"
done
for file in features/registry.json features/README.md package.json bun.lock tsconfig.json; do
  [ -f "$verification/$file" ] || verification_bad="$verification_bad missing $file;"
done
[ -x "$verification/scripts/verify.sh" ] || verification_bad="$verification_bad helper is not executable;"
if [ -e "$plugin/skills/verify-open-pstack" ] || [ -e "$plugin/commands/verify-open-pstack.md" ]; then
  verification_bad="$verification_bad project verifier must not ship in the plugin;"
fi
if [ -n "$verification_bad" ]; then
  note "FAIL: repository-local verification skill: $verification_bad"
  fail=1
else
  note "ok: shared project verification skill has executable helper and maintained feature map"
fi

if release_out="$(python3 "$repo/scripts/release_test.py" 2>&1 && python3 "$repo/scripts/release.py" notes 2>&1 >/dev/null)"; then
  note "ok: release notes build from the CHANGES.md section for the manifest version ($vc)"
else
  note "FAIL: release notes do not build"
  note "$release_out"
  fail=1
fi

note "Checking non-shipped verification helper"
(
  cd "$verification"
  bun install --frozen-lockfile
  bun run test
  bun run typecheck
)

if [ "${PSTACK_STATIC_ONLY:-0}" = "1" ]; then
  exit "$fail"
fi

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/.claude-plugin" "$scratch/skills/foo"
printf '%s\n' '{"name": "testplug", "version": "0.0.1", "description": "native skill repro"}' \
  > "$scratch/.claude-plugin/plugin.json"
cat > "$scratch/skills/foo/SKILL.md" <<'EOF'
---
name: foo
description: collision test skill
---

Say exactly: SKILL-RAN
Then stop. Do not invoke any skill or tool.
EOF

run() {
  claude -p --plugin-dir "$scratch" --model fable --effort max --max-turns 3 "$1" < /dev/null 2>&1
}

check() {
  if printf '%s' "$3" | grep -q "$2"; then
    note "ok: $1 -> $2"
  else
    note "FAIL: $1 expected $2, got: $3"
    fail=1
  fi
}

invoke='Call the Skill tool with skill "testplug:foo" exactly once and follow what it says.'

check "model-initiated Skill-tool invocation" "SKILL-RAN" "$(run "$invoke")"
check "user /testplug:foo invocation" "SKILL-RAN" "$(run '/testplug:foo')"

preloaded_agent_output="$(
  claude -p \
    'Use the Agent tool once with subagent_type pstack:poteto-agent. Give it this task verbatim: "Without invoking Skill or reading files, reply with the first Core principle named in the preloaded poteto-mode skill." Return only the child response.' \
    --plugin-dir "$plugin" \
    --model fable \
    --effort max \
    --max-turns 5 \
    --tools Agent \
    < /dev/null 2>&1 || true
)"
check "poteto-agent preloaded skill" "Laziness Protocol" "$preloaded_agent_output"

exit "$fail"
