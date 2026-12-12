#!/bin/sh
# Install git hooks for this repo.
# Run once after cloning: sh scripts/setup-hooks.sh
#
# sh scripts/setup-hooks.sh --check verifies that the hooks already installed
# in this clone still delegate to the tracked scripts. A clone that ran an
# older revision of this script carries a full-text copy of the hook body,
# which then never follows tracked hook updates; --check reports that drift
# instead of installing anything. A hook that is not installed at all (fresh
# CI checkout) is not drift and passes.

CHECK_ONLY=0
case "${1:-}" in
  --check) CHECK_ONLY=1 ;;
  "") ;;
  *)
    echo "Usage: sh scripts/setup-hooks.sh [--check]" >&2
    exit 2
    ;;
esac

REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)
if [ -z "$REPO_ROOT" ]; then
  echo "Error: not inside a git repository." >&2
  exit 1
fi

cd "$REPO_ROOT" || exit 1
HOOKS_DIR=$(git rev-parse --git-path hooks 2>/dev/null)
case "$HOOKS_DIR" in
  /*) ;;
  *) HOOKS_DIR="$REPO_ROOT/$HOOKS_DIR" ;;
esac
SCRIPTS_DIR="$REPO_ROOT/scripts"

# The single line that proves an installed hook is a delegator rather than a
# copy of some past hook body.
delegator_marker() {
  printf 'exec "$REPO_ROOT/scripts/%s"' "$1"
}

check_hook() {
  script_name="$1"
  hook_name="$2"
  dst="$HOOKS_DIR/$hook_name"
  if [ ! -e "$dst" ]; then
    return 0
  fi
  # git silently skips a hook without the executable bit (modern git prints one
  # hint line and commits anyway), so a 644 pre-commit means the eight theme
  # drift gates stop running on every commit -- while this check, and verify.sh's
  # [hooks] section reading it, would otherwise still report green. Restoring
  # .git from a backup or an archive, copying the repo across filesystems, or any
  # tool that rewrites a hook at 644 gets there. Answering "yes, the gate still
  # runs" when it does not is the one thing this check exists to prevent.
  if [ ! -x "$dst" ]; then
    echo "Error: $dst is not executable; git will skip it." >&2
    echo "       The commit-time gates it runs are silently not running." >&2
    echo "       Fix: sh scripts/setup-hooks.sh" >&2
    return 1
  fi
  if grep -qF "$(delegator_marker "$script_name")" "$dst"; then
    return 0
  fi
  echo "Error: $dst does not delegate to scripts/$script_name." >&2
  echo "       It is a stale copy of an older hook body, so updates to the" >&2
  echo "       tracked hook script never reach this clone." >&2
  echo "       Fix: sh scripts/setup-hooks.sh" >&2
  return 1
}

install_hook() {
  script_name="$1"
  hook_name="$2"
  src="$SCRIPTS_DIR/$script_name"
  dst="$HOOKS_DIR/$hook_name"
  tmp="$dst.tmp.$$"
  if [ ! -x "$src" ]; then
    echo "Error: tracked hook script is missing or not executable: $src" >&2
    exit 1
  fi
  if ! check_hook "$script_name" "$hook_name" 2>/dev/null; then
    # check_hook fails for two different reasons and stops at the first one, so
    # report the same one it found: a delegator that merely lost its executable
    # bit is not a stale hook body, and saying so sends the reader looking for
    # a drift that is not there.
    if [ ! -x "$dst" ]; then
      echo "Reinstalling $hook_name hook (it was not executable, so git was skipping it)."
    else
      echo "Replacing stale $hook_name hook (was not a delegator)."
    fi
  fi
  {
    printf '%s\n' '#!/bin/sh'
    printf '%s\n' 'REPO_ROOT=$(git rev-parse --show-toplevel 2>/dev/null)'
    printf '%s\n' 'if [ -z "$REPO_ROOT" ]; then echo "Hook error: not inside a git repository." >&2; exit 1; fi'
    printf 'exec "$REPO_ROOT/scripts/%s" "$@"\n' "$script_name"
  } > "$tmp"
  chmod +x "$tmp"
  mv "$tmp" "$dst"
  chmod +x "$dst"
  echo "Installed delegator: $hook_name -> scripts/$script_name"
}

if [ "$CHECK_ONLY" -eq 1 ]; then
  drift=0
  check_hook "commit-msg-hook.sh" "commit-msg" || drift=1
  check_hook "pre-commit-hook.sh" "pre-commit" || drift=1
  exit "$drift"
fi

install_hook "commit-msg-hook.sh" "commit-msg"
install_hook "pre-commit-hook.sh" "pre-commit"

echo "Done. Hooks now follow tracked script updates without reinstallation."
echo ""
echo "commit-msg: enforces Conventional Commits format (scripts/commit-msg-lint.mjs)."
echo "  Auto-bumping manifest.json remains DISABLED (run scripts/bump-version.sh before release)."
echo ""
echo "pre-commit (drift guard + UI design-language gates):"
echo "  Theme group: blocks when a docs/theme-surface token/composer/tool or one of"
echo "  the three generated-region CSS files changes and any factory gate fails."
echo "  UI group: blocks when a surface HTML/JS file carries inline spacing or a"
echo "  new unregistered structural class (layout-lint, ui-vocabulary-lint)."
echo "  JS group: blocks when a staged .js/.mjs has a syntax error, or a staged root"
echo "  .js fails eslint (silent catch included) or script-graph-lint."
echo "  Docs group: blocks when a register under .agents/registers/, AGENTS.md, a rule or a"
echo "  skill file fails registers-lint or rules-lint."
echo "  Tooling group: blocks when verify.sh or the eslint baseline changes and"
echo "  their self-tests or the shrink-only baseline check fail."
echo "  Fix:    node docs/theme-surface/tools/sync-all.mjs   (theme)"
echo "          reuse/register the primitive, see .agents/rules/ui-primitives.md (UI)"
echo "  --no-verify is not an option in this repo (AGENTS.md); CI reruns everything."
