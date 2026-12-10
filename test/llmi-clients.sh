#!/usr/bin/env bash
# Hermetic test for `./install --llmi-clients`: a file:// clients repo and a
# throwaway HOME (its dotfiles checkout is a bare folder). Touches nothing
# outside a temp dir.

set -o errexit
set -o nounset
set -o pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(mktemp -d /tmp/llmi-clients.XXXXXX)"
trap 'rm -rf "${ROOT}"' EXIT

REMOTE="${ROOT}/clients.git"
SEED="${ROOT}/seed"
failures=0

gitc() { git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false "${@}"; }

git init -q --bare -b main "${REMOTE}"
git init -q -b main "${SEED}"
mkdir -p "${SEED}/opencode"
echo "export default {}" >"${SEED}/opencode/index.ts"
gitc -C "${SEED}" add opencode
gitc -C "${SEED}" commit -q -m init
git -C "${SEED}" push -q "${REMOTE}" main

# run_llmi NAME [ENV=VAL...] -- ARGS...: install --llmi-clients in a fresh-ish HOME.
run_llmi() {
  local home="${ROOT}/${1}"
  shift
  local envs=()
  while [ "${1}" != "--" ]; do
    envs+=("${1}")
    shift
  done
  shift
  mkdir -p "${home}/dotfiles/.config/opencode/plugins"
  env -i PATH="${PATH}" HOME="${home}" USER="${USER:-test}" LANG=C.UTF-8 \
    GIT_CONFIG_GLOBAL=/dev/null "${envs[@]}" \
    bash "${REPO}/install" "${@}" </dev/null >"${home}.log" 2>&1
}

link_of() { echo "${ROOT}/${1}/dotfiles/.config/opencode/plugins/llmi"; }

pass() { echo "ok:   ${1}"; }
fail() {
  echo "FAIL: ${1}" >&2
  failures=$((failures + 1))
}

# clones_and_links
if run_llmi a -- --llmi-clients "file://${REMOTE}" &&
  [ -f "${ROOT}/a/gitprojects/clients/opencode/index.ts" ] &&
  [ "$(readlink "$(link_of a)")" = "${ROOT}/a/gitprojects/clients/opencode" ]; then
  pass "clones into ~/gitprojects/<repo> and links plugins/llmi to its opencode/"
else
  fail "clones and links (see a.log)"
fi

# rerun_without_url_updates_linked_clone
echo "// more" >"${SEED}/opencode/catalog.ts"
gitc -C "${SEED}" add opencode
gitc -C "${SEED}" commit -q -m more
git -C "${SEED}" push -q "${REMOTE}" main
if run_llmi a -- --llmi-clients && [ -f "${ROOT}/a/gitprojects/clients/opencode/catalog.ts" ]; then
  pass "re-run without a URL updates the linked clone"
else
  fail "re-run without a URL updates the linked clone (see a.log)"
fi

# honours_LLMI_CLIENTS_DIR
if run_llmi b "LLMI_CLIENTS_DIR=${ROOT}/b/src/llmi" -- --llmi-clients="file://${REMOTE}" &&
  [ "$(readlink "$(link_of b)")" = "${ROOT}/b/src/llmi/opencode" ]; then
  pass "honours LLMI_CLIENTS_DIR"
else
  fail "honours LLMI_CLIENTS_DIR (see b.log)"
fi

# relative_LLMI_CLIENTS_DIR_links_absolute
mkdir -p "${ROOT}/g/work"
if (cd "${ROOT}/g/work" && run_llmi g "LLMI_CLIENTS_DIR=rel/llmi" -- --llmi-clients "file://${REMOTE}") &&
  [ -f "$(link_of g)/index.ts" ] &&
  [ "$(readlink "$(link_of g)")" = "${ROOT}/g/work/rel/llmi/opencode" ]; then
  pass "a relative LLMI_CLIENTS_DIR gives an absolute, working link"
else
  fail "a relative LLMI_CLIENTS_DIR gives an absolute, working link (see g.log)"
fi

# relative_link_rerun_updates_its_clone
mkdir -p "${ROOT}/h/dotfiles/.config/gitprojects"
git clone -q "file://${REMOTE}" "${ROOT}/h/dotfiles/.config/gitprojects/clients"
git -C "${ROOT}/h/dotfiles/.config/gitprojects/clients" reset -q --hard HEAD~1
mkdir -p "${ROOT}/h/dotfiles/.config/opencode/plugins"
ln -s ../../gitprojects/clients/opencode "$(link_of h)"
if (cd "${ROOT}" && run_llmi h -- --llmi-clients) &&
  [ -f "${ROOT}/h/dotfiles/.config/gitprojects/clients/opencode/catalog.ts" ] &&
  [ -f "$(link_of h)/catalog.ts" ]; then
  pass "a relative link is resolved from its own folder on a re-run"
else
  fail "a relative link is resolved from its own folder on a re-run (see h.log)"
fi

# no_url_non_interactive_errors
if run_llmi c -- --llmi-clients; then
  fail "--llmi-clients without URL, clone or terminal should fail"
elif grep -q -- "--llmi-clients URL" "${ROOT}/c.log"; then
  pass "no URL without a terminal fails with a hint"
else
  fail "no URL: error lacks the '--llmi-clients URL' hint (see c.log)"
fi

# real_plugin_folder_is_left_alone
mkdir -p "$(link_of d)"
echo keep >"$(link_of d)/index.ts"
if run_llmi d -- --llmi-clients "file://${REMOTE}"; then
  fail "a real plugins/llmi folder should fail"
elif [ ! -L "$(link_of d)" ] && [ "$(cat "$(link_of d)/index.ts")" = keep ] &&
  grep -q "move it away" "${ROOT}/d.log"; then
  pass "a real plugins/llmi folder fails and is left alone"
else
  fail "a real plugins/llmi folder was replaced (see d.log)"
fi

# repo_without_opencode_folder_errors
git init -q --bare -b main "${ROOT}/other.git"
git -C "${SEED}" push -q "${ROOT}/other.git" "$(gitc -C "${SEED}" commit-tree -m empty 4b825dc642cb6eb9a060e54bf8d69288fbee4904):refs/heads/main"
if run_llmi e -- --llmi-clients "file://${ROOT}/other.git"; then
  fail "a repo without opencode/ should fail"
elif [ ! -e "$(link_of e)" ] && grep -q "no opencode/ folder" "${ROOT}/e.log"; then
  pass "a repo without opencode/ fails without linking"
else
  fail "a repo without opencode/: wrong error or a link (see e.log)"
fi

# wiki_and_llmi_conflict
if run_llmi f -- --wiki "file://${REMOTE}" --llmi-clients "file://${REMOTE}"; then
  fail "--wiki with --llmi-clients should fail"
elif grep -q "one at a time" "${ROOT}/f.log" && [ ! -e "${ROOT}/f/gitprojects" ]; then
  pass "--wiki with --llmi-clients fails before doing either"
else
  fail "--wiki with --llmi-clients: wrong error or partial run (see f.log)"
fi

[ "${failures}" -eq 0 ]
