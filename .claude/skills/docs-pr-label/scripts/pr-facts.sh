#!/usr/bin/env bash
# Gather the facts needed to pick a review level (lv1-lv5) for docs PRs:
# which files changed and how, whether pages are new, SDK pages, heading and
# step changes, screenshot changes and third-party products mentioned. It also
# collects evidence for the product-code-checked label: product code the PR
# cites, spot-checked against a local clone of the kinde repo.
# Read-only: it never changes a PR or the local clone.
#
# Usage: pr-facts.sh [--repo owner/repo] [--all] [PR_NUMBER ...]
#   --repo  defaults to kinde-oss/documentation
#   --all   with no PR numbers, include open PRs that already have one lv label
#   PR numbers given: report exactly those PRs, whatever their labels.
#   No PR numbers: every open, non-draft PR without exactly one lv label.
#   KINDE_REPO (env) is the local kinde clone to check against. Without it:
#   the kinde clone the script sits in or is run from, then a kinde folder
#   next to that repo, then ~/Kinde-codebases/kinde. Checks use its
#   origin/master as last fetched.
set -euo pipefail

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
CALLER_TOP=$(git rev-parse --show-toplevel 2>/dev/null || true)
SELF_TOP=$(git -C "$(dirname "$SELF")" rev-parse --show-toplevel 2>/dev/null || true)

# A kinde product clone has the app code and a fetched origin/master.
is_kinde() {
  [ -n "$1" ] && [ -d "$1/app/src" ] &&
    git -C "$1" rev-parse -q --verify origin/master >/dev/null 2>&1
}
find_kinde() {
  local c
  if [ -n "${KINDE_REPO:-}" ]; then
    # Resolve a relative path now: the script changes directory below.
    case "$KINDE_REPO" in /*) echo "$KINDE_REPO" ;; *) echo "$PWD/$KINDE_REPO" ;; esac
    return
  fi
  for c in "$SELF_TOP" "$CALLER_TOP" \
           "${SELF_TOP:+$(dirname "$SELF_TOP")/kinde}" \
           "${CALLER_TOP:+$(dirname "$CALLER_TOP")/kinde}" \
           "$HOME/Kinde-codebases/kinde"; do
    if is_kinde "$c"; then echo "$c"; return; fi
  done
  echo "$HOME/Kinde-codebases/kinde"
}
KINDE_REPO=$(find_kinde)

# Run from a neutral folder so a repo's tool manager config (mise, asdf
# .tool-versions) can't print warnings into the report.
cd "${TMPDIR:-/tmp}"

# Scratch files: PR metadata and patches go through files, not arguments,
# because a large PR's patches can exceed the OS argument limit.
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
META="$WORK/meta.json"
FILES="$WORK/files.json"
TREE="$WORK/kinde-tree"

# Run gh quietly: its stderr hints only show when the command fails.
q() {
  local err="$WORK/err" out
  if ! out=$("$@" 2>"$err"); then cat "$err" >&2; return 1; fi
  printf '%s\n' "$out"
}

REPO="kinde-oss/documentation"
ALL=0
PRS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --all) ALL=1; shift ;;
    -h|--help) sed -n 2,17p "$SELF"; exit 0 ;;
    *) PRS+=("${1#\#}"); shift ;;
  esac

done

# Current level labels and their wording, read live so a reworded label needs
# no edit here.
echo "== Review-level labels in $REPO"
q gh label list --repo "$REPO" --limit 300 --json name,description \
  | jq -r '.[] | select(.name | test("^(lv[1-5]|urgent|product-code-checked)$")) | "  \(.name): \(.description // "")"' | sort
echo
if git -C "$KINDE_REPO" rev-parse -q --verify origin/master >/dev/null 2>&1; then
  KINDE_OK=1
  echo "== Product code checks use $KINDE_REPO origin/master @ $(git -C "$KINDE_REPO" log -1 --format='%h, committed %cs' origin/master)"
else
  KINDE_OK=0
  echo "== No kinde clone with origin/master at $KINDE_REPO: product code references are listed but not checked"
fi
echo

if [ ${#PRS[@]} -eq 0 ]; then
  # Capture first so a failed lookup stops the script instead of looking like
  # an empty queue (process substitution would hide the exit status).
  FOUND=$(q gh pr list --repo "$REPO" --state open --limit 200 --json number,isDraft,labels \
    | jq -r --argjson all "$ALL" '
        .[] | select(.isDraft | not)
        | ([.labels[].name | select(test("^lv[1-5]$"))] | length) as $n
        | select($all == 1 or $n != 1) | .number' | sort -n)
  while IFS= read -r n; do [ -z "$n" ] || PRS+=("$n"); done <<<"$FOUND"
  if [ ${#PRS[@]} -eq 0 ]; then
    echo "No open PRs need a review level."
    exit 0
  fi
  echo "== ${#PRS[@]} PR(s) in scope: ${PRS[*]}"
  echo
fi

for N in "${PRS[@]}"; do
  q gh pr view "$N" --repo "$REPO" --json number,title,url,author,body,labels,isDraft,state,headRefOid >"$META"
  q gh api --paginate "repos/$REPO/pulls/$N/files?per_page=100" --jq '.[]' | jq -s -c . >"$FILES"

  jq -rn --slurpfile M "$META" --slurpfile F "$FILES" '
    $M[0] as $m | $F[0] as $f |
    def docpage: test("^src/content/docs/.*\\.mdx?$");
    def sdkpage: test("^src/content/docs/developer-tools/sdks/");
    def lines($re): [(.patch // "") | split("\n")[] | select(test($re))];
    def added: lines("^\\+(?!\\+\\+)");
    def removed: lines("^-(?!--)");
    def heading: test("^[+-]\\s{0,3}#{1,6}\\s");
    def step: test("^[+-]\\s*\\d+\\.\\s");
    def image: test("imagedelivery\\.net|!\\[|<Image|\\.(png|jpe?g|webp|gif|svg)\\b"; "i");
    def link: test("\\]\\(|href=");
    # Third-party products whose own console or docs a reader must follow.
    def external: [scan("(?i)\\b(google cloud|gcp|google workspace|azure|entra|microsoft|aws|amazon|cognito|okta|auth0|clerk|cloudflare|vercel|netlify|stripe|apple developer|app store connect|firebase|github|gitlab|bitbucket|slack|twilio|sendgrid|mailgun|postmark|resend|ses|salesforce|hubspot|supabase|prisma|zapier|onelogin|ping identity|jumpcloud|linkedin|facebook|meta|twitter|discord)\\b")[] | ascii_downcase] ;

    ($m.labels | map(.name)) as $labels
    | ($f | map(. + {
        doc: (.filename | docpage),
        sdk: (.filename | sdkpage),
        add: added, rem: removed
      })) as $files
    | ($files | map(select(.doc))) as $docs
    | ($files | map(select(.doc | not))) as $other
    | ([$docs[] | (.add + .rem)[]]) as $doclines
    | ([$doclines[] | select(heading)] | length) as $headings
    | ([$doclines[] | select(step)] | length) as $steps
    | ([$doclines[] | select(image)] | length) as $images
    | ([$doclines[] | select(link)] | length) as $links
    | ([$docs[] | .add[]] | join("\n") | external | unique) as $ext
    # Mentions inside numbered steps suggest the reader works in that product.
    | ([$docs[] | .add[] | select(step)] | join("\n") | external | unique) as $extsteps
    | ([$docs[] | select(.status == "added")] | length) as $newdocs
    | ([$docs[] | select(.sdk)] | length) as $sdkdocs
    | ([$docs[] | .additions + .deletions] | add // 0) as $docchurn
    | ([$labels[] | select(test("^lv[1-5]$"))]) as $lvs
    # Mechanical starting point only; the skill decides the final level.
    | (if $newdocs > 0 then "lv5 (new doc page)"
       elif ($extsteps | length) > 0 then "lv5? (added steps mention \($extsteps | join(", ")); check whether readers work in that product)"
       elif $sdkdocs > 0 then "lv4 (SDK pages changed)"
       elif ($docs | length) >= 2 then "lv3? (several doc pages; lv1 if every page only gets the same mechanical fix)"
       elif ($docs | length) == 1 and ($headings > 0 or $steps > 0 or $docchurn > 20) then "lv2 (one page, structure, steps or a sizeable rewrite)"
       elif ($docs | length) == 1 then "lv1 (one page, small change, no heading or step changes)"
       elif ($other | length) > 0 then "lv1? (no doc pages; tooling, config or site code, not covered by the handbook)"
       else "none (no files)" end) as $hint
    | "== PR #\($m.number): \($m.title)",
      "url: \($m.url)",
      "head: \($m.headRefOid)",
      "author: \($m.author.login)   state: \($m.state)\(if $m.isDraft then " (draft)" else "" end)",
      "labels: \(if ($labels | length) > 0 then ($labels | join(", ")) else "(none)" end)",
      "current level: \(if ($lvs | length) == 0 then "none" elif ($lvs | length) == 1 then $lvs[0] else "SEVERAL: \($lvs | join(", "))" end)",
      "files: \($files | length) (\($docs | length) doc page(s), \($newdocs) new, \($sdkdocs) SDK; \($other | length) other)",
      ($files[] | "  \(.status | .[0:3]) +\(.additions)/-\(.deletions)  \(.filename)\(if .previous_filename then "  (from \(.previous_filename))" else "" end)\(if .patch == null and .status != "removed" then "  [no patch: binary or too large]" else "" end)"),
      "doc lines changed: \($docchurn)   heading lines: \($headings)   step lines: \($steps)   image lines: \($images)   link lines: \($links)",
      "third-party mentions in added doc lines: \(if ($ext | length) > 0 then ($ext | join(", ")) else "none" end)\(if ($extsteps | length) > 0 then "   (in steps: \($extsteps | join(", ")))" else "" end)",
      "starting point: \($hint)",
      "body: \(($m.body // "") | gsub("<!--[\\s\\S]*?-->"; "") | gsub("\\s+"; " ") | .[0:500] | if . == "" or . == " " then "(empty)" else . end)"'

  # Evidence for product-code-checked: what the PR cites, and whether it holds.
  EVID=$(jq -c -n --slurpfile M "$META" --slurpfile F "$FILES" '
    $M[0] as $m | $F[0] as $f |
    ($m.body // "" | gsub("<!--[\\s\\S]*?-->"; "")) as $b
    | {
        paths: ([$b | scan("`((?:app|tools|server|packages)/[A-Za-z0-9_./\\[\\]-]+|[A-Za-z0-9_./-]+\\.(?:roast|go|sql))`")[0]]
                | map(sub("[.,:;)]+$"; "")) | unique | .[0:20]),
        shas: ([$b | scan("`([0-9a-f]{7,40})`")[0]] | unique | .[0:10]),
        product_claim: ($b | test("(?i)(checked|verified|confirmed|cross-checked|traced)[^.]{0,60}\\b(product|kinde|app)\\b[^.]{0,20}\\b(code|source|repo)|product references|kinde[` ]+(repo|origin/master)"; "x")),
        sdk_claim: ($b | test("(?i)sdk (source|code|repo)")),
        ui: ([$f[] | select(.filename | test("^src/content/docs/.*\\.mdx?$"))
              | (.patch // "") | split("\n")[] | select(test("^\\+(?!\\+\\+)"))
              | scan("\\*\\*([^*`]{4,60})\\*\\*")[0]
              # A navigation path ("Settings > Billing") is checked step by step.
              | split(" > ")[] | gsub("^\\s+|\\s+$"; "")
              | select(length >= 4 and (test("^\\[.*\\]$") | not))
              | select(test(":$|^(Note|Tip|Important|Warning|Caution|Example)\\b"; "i") | not)]
             | unique | sort_by(-length) | .[0:12])
      }')
  # Plain strings and counters, not arrays: macOS ships bash 3.2, where empty
  # arrays trip set -u.
  echo "product code evidence:"
  echo "  claim in body: product code $(jq -r 'if .product_claim then "yes" else "no" end' <<<"$EVID"), SDK source $(jq -r 'if .sdk_claim then "yes" else "no" end' <<<"$EVID")"
  CPATHS=$(jq -r '.paths[]' <<<"$EVID")
  CSHAS=$(jq -r '.shas[]' <<<"$EVID")
  UI=$(jq -r '.ui[]' <<<"$EVID")
  if [ "$KINDE_OK" = 1 ]; then
    if [ -n "$CPATHS" ]; then
      [ -s "$TREE" ] || git -C "$KINDE_REPO" ls-tree -r -t --name-only origin/master >"$TREE"
      n=0; ok=0; miss=""; byname=""
      while IFS= read -r pth; do
        n=$((n+1))
        # Whole path segments only, never a prefix of a longer name. Exit 0:
        # the exact path or folder. A path that starts at a kinde root folder
        # (app/, tools/, server/, packages/, or any top-level folder in the
        # tree) must match exactly. Exit 2: a bare file name or
        # partial path whose trailing segments match, so it may be a
        # different file with the same name. Exit 1: not found.
        rc=0
        awk -v p="${pth%/}" '
          BEGIN {
            top = (i = index(p, "/")) ? substr(p, 1, i - 1) : ""
            full = top ~ /^(app|tools|server|packages)$/
          }
          $0 == p { e = 1; exit }
          top != "" && $0 == top { full = 1 }
          substr($0, length($0) - length(p)) == "/" p { s = 1 }
          END { exit e ? 0 : (s && !full ? 2 : 1) }' "$TREE" || rc=$?
        case $rc in
          0) ok=$((ok+1)) ;;
          2) ok=$((ok+1)); byname="$byname $pth" ;;
          *) miss="$miss $pth" ;;
        esac
      done <<<"$CPATHS"
      echo "  cited files: $ok/$n found in kinde${miss:+; missing:$miss}${byname:+; matched by name only, check the folder:$byname}"
    else
      echo "  cited files: none"
    fi
    if [ -n "$CSHAS" ]; then
      n=0; ok=0; miss=""
      while IFS= read -r sha; do
        n=$((n+1))
        if git -C "$KINDE_REPO" cat-file -e "$sha^{commit}" 2>/dev/null; then ok=$((ok+1)); else miss="$miss $sha"; fi
      done <<<"$CSHAS"
      echo "  cited commits: $ok/$n found${miss:+; not in local clone (fetch, or not a kinde commit):$miss}"
    else
      echo "  cited commits: none"
    fi
    if [ -n "$UI" ]; then
      pat="$WORK/ui-terms"; printf '%s\n' "$UI" >"$pat"
      hits=$(git -C "$KINDE_REPO" grep -h -o -F -f "$pat" origin/master -- app 2>/dev/null | sort -u || true)
      n=0; ok=0; miss=""
      while IFS= read -r u; do
        n=$((n+1))
        if grep -qxF -- "$u" <<<"$hits"; then ok=$((ok+1)); else miss="$miss \"$u\""; fi
      done <<<"$UI"
      echo "  bold UI terms in added lines found in kinde app/: $ok/$n${miss:+; not found:$miss}"
    else
      echo "  bold UI terms in added lines: none"
    fi
  else
    echo "  cited files: $(echo $CPATHS)"
    echo "  cited commits: $(echo $CSHAS)"
  fi
  echo
done
