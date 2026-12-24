#!/usr/bin/env bash
# Gather the facts needed to pick a review level (lv1-lv6) for docs PRs:
# which files changed and how, whether pages are new, SDK pages, heading and
# step changes, screenshot changes, third-party products mentioned, wording
# about money, permissions, irreversible actions or losing access, and related
# PRs that change the same pages' neighbours. It also reports the code-checked
# labels (product-code-checked, sdk-code-checked), whether the PR changed
# after them and whether the person who added each one is allowed to, and flags
# internal product references in the public description or commit messages.
# Read-only: it never changes a PR or the local clone.
#
# Usage: pr-facts.sh [--repo owner/repo] [--all] [PR_NUMBER ...]
#   --repo  defaults to kinde-oss/documentation
#   --all   with no PR numbers, include open PRs that already have one lv label
#   PR numbers given: report exactly those PRs, whatever their labels.
#   No PR numbers: every open, non-draft PR without exactly one lv label.
#   Dependabot PRs are always skipped: they are handled elsewhere.
#   KINDE_REPO (env) is the path to your local clone of the product repo, used
#   for the UI-term hint and the internal-reference check. Both use its default
#   branch as last fetched. What counts as internal is read from that clone when
#   the script runs: this file is public, so never write it here. If KINDE_REPO
#   isn't set, UI terms aren't checked and only commit hashes named as such are
#   flagged.
#   PRODUCT_CHECKERS_TEAM and SDK_CHECKERS_TEAM (env) name the org teams whose
#   members may add product-code-checked and sdk-code-checked. They default to
#   giants-kinde and sdk-engineers.
set -euo pipefail

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
# Resolve a relative path now: the script changes directory below.
KINDE_REPO="${KINDE_REPO:-}"
case "$KINDE_REPO" in ""|/*) ;; *) KINDE_REPO="$PWD/$KINDE_REPO" ;; esac

# Run from a neutral folder so a repo's tool manager config (mise, asdf
# .tool-versions) can't print warnings into the report.
cd "${TMPDIR:-/tmp}"

# Scratch files: PR metadata and patches go through files, not arguments,
# because a large PR's patches can exceed the OS argument limit.
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
META="$WORK/meta.json"
FILES="$WORK/files.json"
EVENTS="$WORK/events.json"
SIBS="$WORK/siblings.json"
COMMITS="$WORK/commits.json"
PUSHES="$WORK/pushes.json"
TEAMS="$WORK/teams"
: >"$TEAMS"
TREE="$WORK/kinde-tree"
DOCS_TREE="$WORK/docs-tree"

# Run gh quietly: its stderr hints only show when the command fails.
q() {
  local err="$WORK/err" out
  if ! out=$("$@" 2>"$err"); then cat "$err" >&2; return 1; fi
  printf '%s\n' "$out"
}

# Is LOGIN an active member of org team TEAM? Prints yes, no or unknown.
# no needs proof: GitHub answered 404 for the member and the team itself can be
# read. Anything else (an account outside the org, a timeout, a rate limit) is
# unknown, which isn't cached, so the next PR asks again.
cached() { awk -v k="$1" 'index($0, k " ") == 1 { print $NF; exit }' "$TEAMS"; }
in_team() {
  local team="$1" login="$2" ans state err="$WORK/team-err"
  ans=$(cached "$team $login")
  if [ -z "$ans" ]; then
    if state=$(gh api "orgs/$ORG/teams/$team/memberships/$login" --jq .state 2>"$err"); then
      if [ "$state" = active ]; then ans=yes; else ans=no; fi
    elif grep -q 'HTTP 404' "$err" && gh api "orgs/$ORG/teams/$team" --silent 2>/dev/null; then
      ans=no
    else
      ans=unknown
    fi
    [ "$ans" = unknown ] || echo "$team $login $ans" >>"$TEAMS"
  fi
  echo "$ans"
}

# Is the code-checked LABEL on this PR allowed? Prints yes, no or unknown, or
# nothing when the PR doesn't carry the label.
label_ok() {
  local label="$1" team="$2" by
  jq -e --arg l "$label" '[.labels[].name] | index($l)' "$META" >/dev/null || return 0
  by=$(jq -r --arg l "$label" '[.[] | select(.event == "labeled" and .label == $l)] | max_by(.at) | .by // ""' "$EVENTS")
  if [ -n "$by" ]; then in_team "$team" "$by"; else echo unknown; fi
}

# Every commit on PR $1, oldest first, with its parents. gh pr view stops at
# 100 commits, so page through GraphQL. GitHub lists at most 250 for any PR but
# counts them all, so complete is false when some are missing.
get_commits() {
  q gh api graphql --paginate -f owner="${REPO%%/*}" -f name="${REPO#*/}" -F number="$1" -f query='
    query($owner: String!, $name: String!, $number: Int!, $endCursor: String) {
      repository(owner: $owner, name: $name) { pullRequest(number: $number) {
        commits(first: 100, after: $endCursor) {
          totalCount pageInfo { hasNextPage endCursor }
          nodes { commit { oid committedDate messageHeadline messageBody parents(first: 10) { nodes { oid } } } }
        } } } }' \
    | jq -s -c '[.[].data.repository.pullRequest.commits] as $p
        | [$p[].nodes[].commit | .parents = [.parents.nodes[].oid]] as $c
        | {commits: $c, complete: (($c | length) == $p[0].totalCount)}' >"$COMMITS"
}

# Pushes to the PR's branch, oldest first, from GitHub's activity log. It has
# the time each push arrived, which a commit's own dates don't: a commit can be
# made before a check and pushed after it. null when the log can't be read.
get_pushes() {
  local head_repo ref
  head_repo=$(jq -r '.headRepository.nameWithOwner // ""' "$META")
  ref=$(jq -r '"refs/heads/" + .headRefName | @uri' "$META")
  if [ -z "$head_repo" ] ||
     ! gh api --paginate "repos/$head_repo/activity?ref=$ref&per_page=100" --jq '.[] | {at: .timestamp, after}' 2>/dev/null \
       | jq -s -c 'reverse | map(select(.after | test("^0+$") | not))' >"$PUSHES" 2>/dev/null; then
    echo null >"$PUSHES"
  fi
}

# Has the PR changed since LABEL was last added? Prints one line of JSON:
# {state: fresh | stale | unknown, checked, note, last}. The label vouches for
# the revision that was the branch head when it was added.
# Merges from the base branch leave what the PR says unchanged, so they don't
# count. A merge qualifies by its parents, not its subject: it continues this
# PR's commits, and everything it brings in is outside them, so on the base.
freshness() {
  local out checked base
  out=$(jq -c -n --arg l "$1" --slurpfile C "$COMMITS" --slurpfile P "$PUSHES" --slurpfile E "$EVENTS" '
    $C[0] as $c | $P[0] as $p
    | ([$E[0][] | select(.event == "labeled" and .label == $l)] | max_by(.at) | .at) as $t
    | ($c.commits | map({key: .oid, value: .}) | from_entries) as $pr
    # Strictly before: a push in the same second may have come after the label.
    | (if $t == null or $p == null then null else ([$p[] | select(.at < $t)] | last | .after) end) as $checked
    | if $t == null then {state: "unknown", note: "no record of when it was added"}
      elif ($c.complete | not) then {state: "unknown", note: "GitHub did not return every commit"}
      elif $p == null then {state: "unknown", note: "the push log could not be read"}
      elif $checked == null then {state: "unknown", note: "no push record from before it was added, so the revision that was checked is not known"}
      elif $pr[$checked] == null then {state: "stale", checked: $checked, note: "the branch history was rewritten since"}
      else
        ({seen: {}, todo: [$checked]}
          | until(.todo == [];
              .todo[0] as $o
              | if .seen[$o] or $pr[$o] == null then .todo |= .[1:]
                else .seen[$o] = true | .todo = .todo[1:] + $pr[$o].parents end)
          | .seen) as $seen
        | [$c.commits[] | select($seen[.oid] | not)] as $after
        | [$after[] | select((.parents | length) >= 2 and $pr[.parents[0]] != null
            and all(.parents[1:][]; $pr[.] == null) | not)] as $real
        | if ($after | length) == 0 then {state: "fresh", checked: $checked, note: "no commits since"}
          elif ($real | length) == 0 then {state: "needs_compare", checked: $checked, note: "only merges from the base branch since"}
          else {state: "stale", checked: $checked, last: ([$real[].committedDate] | max), note: "\($real | length) commit(s) since"} end
      end')
  if [ "$(jq -r .state <<<"$out")" = needs_compare ]; then
    # Always turned into one of the three states below.
    # A merge can also carry edits, for example a conflict resolved by hand.
    # Compare the lines the PR changes at the checked revision and now.
    checked=$(jq -r .checked <<<"$out")
    base=$(jq -r .baseRefOid "$META")
    if gh api "repos/$REPO/compare/$base...$checked" >"$WORK/compare.json" 2>/dev/null; then
      out=$(jq -c --slurpfile A "$WORK/compare.json" --slurpfile B "$FILES" '
        def sig: map({filename, status, lines: (if .patch then [.patch | split("\n")[] | select(test("^[+-]"))] else .sha end)}) | sort_by(.filename);
        if ($A[0].files | length) >= 300 then .state = "unknown" | .note = "a merge since, and too many files to compare"
        elif ($A[0].files | sig) == ($B[0] | sig) then .state = "fresh"
        else .state = "stale" | .note = "a merge since changed the PR\u0027s own lines" end' <<<"$out")
    else
      out=$(jq -c '.state = "unknown" | .note = "a merge since that could not be compared"' <<<"$out")
    fi
  fi
  printf '%s\n' "$out"
}

# A regex for the names that point at the product repo: where it's hosted and
# its owner/name, read from the clone's remotes. A public host isn't a private
# name, so for one only owner/name counts. Lowercase, and matched against
# lowercased text. Empty when there's nothing to match.
private_names() {
  git -C "$KINDE_REPO" remote | while IFS= read -r r; do git -C "$KINDE_REPO" remote get-url "$r"; done \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's#^[a-z+]+://##; s#^[^/@]*@##; s#:[0-9]+/#/#; s#:#/#; s#(\.git)?/*$##' \
    | jq -R -r -s '
        def esc: gsub("(?<c>[^A-Za-z0-9/_-])"; "\\\(.c)");
        [split("\n")[] | select(test("^[^/]+\\.[^/]+/.")) | split("/")
          | (.[0] | split(".")) as $host | (.[1:] | join("/")) as $slug
          | "(?<![\\w-])\($slug | esc)(?![\\w-])",
            (select(.[0] | test("^(ssh\\.)?(github\\.com|gitlab\\.com|bitbucket\\.org)$") | not)
              | (if ($host | length) > 2 then $host[1:] else $host end | join(".") | esc) as $domain
              | "(?<![\\w-])(?:[\\w-]+\\.)*\($domain)(?![\\w-])[^\\s)`>]*",
                # The host name itself, unless it is a word anyone might use.
                ($host[0] | select(($host | length) > 2 and (test("^(git|ssh|www|code|source|repo)$") | not))
                  | "\\b\(esc)\\b"))]
        | unique | sort_by(-length) | join("|")'
}

# Is path $1 in one of the listed files? Matches whole paths or whole trailing
# segments only, so client.go doesn't match some_client.go.
in_list() {
  local p="$1"; shift
  awk -v p="$p" '$0 == p || substr($0, length($0) - length(p)) == "/" p { f = 1; exit } END { exit !f }' "$@"
}
# Does path $1 name a product file or folder?
is_internal_path() {
  local p="${1%/}" top two
  top="${p%%/*}"
  if [ "$top" = "$p" ]; then
    # A bare file name counts when it's specific to the product: not a config or
    # web file name that every project has, nor one it uses all over.
    case "$p" in .*|*.js|*.mjs|*.cjs|*.jsx|*.ts|*.tsx|*.json|*.md|*.mdx|*.css|*.html|*.svg|*.png|*.jpg|*.webp|*.yml|*.yaml|*.toml|*.txt|*.sh) return 1 ;; esac
    awk -F/ -v p="$p" '$NF == p { n++ } END { exit !(n >= 1 && n <= 3) }' "$TREE" || return 1
  elif [[ "${p##*/}" == *.* ]] && in_list "$p" "$TREE"; then :
  else
    # A folder, or a file since renamed: it counts when it starts in a folder
    # the product has.
    two="${p#*/}"; two="$top/${two%%/*}"
    [[ "$p" != .* ]] && grep -qxF -- "$two" "$TREE" || return 1
  fi
  # A path the docs repo or this PR has too gives nothing away.
  if [ ! -e "$DOCS_TREE" ]; then
    gh api "repos/$REPO/git/trees/HEAD?recursive=1" --jq '.tree[].path' >"$DOCS_TREE" 2>/dev/null || : >"$DOCS_TREE"
  fi
  jq -r '.[] | .filename, (.previous_filename // empty)' "$FILES" >"$WORK/pr-paths"
  ! in_list "$p" "$DOCS_TREE" "$WORK/pr-paths"
}

REPO="kinde-oss/documentation"
PRODUCT_TEAM="${PRODUCT_CHECKERS_TEAM:-giants-kinde}"
SDK_TEAM="${SDK_CHECKERS_TEAM:-sdk-engineers}"
SIB_MAX=1000 # GitHub search returns no more than this
ALL=0
PRS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="$2"; shift 2 ;;
    --all) ALL=1; shift ;;
    -h|--help) awk 'NR > 1 && !/^#/ { exit } NR > 1' "$SELF"; exit 0 ;;
    *) PRS+=("${1#\#}"); shift ;;
  esac
done
ORG="${REPO%%/*}"

# Current level labels and their wording, read live so a reworded label needs
# no edit here.
echo "== Review-level labels in $REPO"
q gh label list --repo "$REPO" --limit 300 --json name,description \
  | jq -r '.[] | select(.name | test("^(lv[1-6]|urgent|product-code-checked|sdk-code-checked)$")) | "  \(.name): \(.description // "")"' | sort
echo
echo "== Allowed to add code-checked labels: product-code-checked, members of $ORG/$PRODUCT_TEAM; sdk-code-checked, members of $ORG/$SDK_TEAM"
echo
KINDE_OK=0
KINDE_REF=""
NAMES=""
if [ -n "$KINDE_REPO" ]; then
  KINDE_REF=$(git -C "$KINDE_REPO" symbolic-ref -q --short refs/remotes/origin/HEAD 2>/dev/null || true)
fi
if [ -n "$KINDE_REF" ] && git -C "$KINDE_REPO" rev-parse -q --verify "$KINDE_REF^{commit}" >/dev/null 2>&1; then
  KINDE_OK=1
  NAMES=$(private_names)
  echo "== UI-term and internal-reference checks use $KINDE_REPO $KINDE_REF @ $(git -C "$KINDE_REPO" log -1 --format='%h, committed %cs' "$KINDE_REF")"
else
  echo "== No product clone with a known default branch at KINDE_REPO (${KINDE_REPO:-not set}): UI terms aren't checked, and only commit hashes named as such are flagged"
  if [ -n "$KINDE_REPO" ] && git -C "$KINDE_REPO" rev-parse --git-dir >/dev/null 2>&1; then
    echo "   To set the default branch: git -C \"$KINDE_REPO\" remote set-head origin -a"
  fi
fi
echo

if [ ${#PRS[@]} -eq 0 ]; then
  # Capture first so a failed lookup stops the script instead of looking like
  # an empty queue (process substitution would hide the exit status).
  FOUND=$(q gh pr list --repo "$REPO" --state open --limit 200 --json number,isDraft,labels,author,headRefName \
    | jq -r --argjson all "$ALL" '
        .[] | select(.isDraft | not)
        | select((.author.login | test("dependabot"; "i")) or (.headRefName | startswith("dependabot/")) | not)
        | ([.labels[].name | select(test("^lv[1-6]$"))] | length) as $n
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
  q gh pr view "$N" --repo "$REPO" --json number,title,url,author,body,labels,isDraft,state,headRefOid,headRefName,headRepository,baseRefOid,createdAt >"$META"
  if jq -e '(.author.login | test("dependabot"; "i")) or (.headRefName | startswith("dependabot/"))' "$META" >/dev/null; then
    echo "== PR #$N: skipped, Dependabot PR (handled elsewhere)"
    echo
    continue
  fi
  q gh api --paginate "repos/$REPO/pulls/$N/files?per_page=100" --jq '.[]' | jq -s -c . >"$FILES"
  q gh api --paginate "repos/$REPO/issues/$N/events?per_page=100" \
    --jq '.[] | select(.event == "labeled" or .event == "unlabeled") | {event, label: .label.name, at: .created_at, by: .actor.login}' \
    | jq -s -c . >"$EVENTS"
  get_commits "$N"
  FRESH='{}'
  FLABELS=$(jq -r '.labels[].name | select(test("^(lv[1-6]|product-code-checked|sdk-code-checked)$"))' "$META")
  if [ -n "$FLABELS" ]; then
    get_pushes
    while IFS= read -r l; do
      FRESH=$(jq -c --arg l "$l" --argjson v "$(freshness "$l")" '.[$l] = $v' <<<"$FRESH")
    done <<<"$FLABELS"
  fi
  # GitHub lets anyone with triage access add any label, so a code-checked
  # label counts only when a member of the matching team added it.
  POK=$(label_ok product-code-checked "$PRODUCT_TEAM")
  SOK=$(label_ok sdk-code-checked "$SDK_TEAM")
  # Related PRs: same author, created within 14 days either side, sharing a
  # doc folder with this PR. Doc refreshes are often split one page per PR,
  # and the pages still have to agree.
  RANGE=$(jq -r '.createdAt | fromdateiso8601 | [. - 14*86400, . + 14*86400] | map(strftime("%Y-%m-%d")) | join("..")' "$META")
  AUTHOR=$(jq -r '.author.login' "$META")
  if [[ "$AUTHOR" == app/* ]]; then
    echo '[]' >"$SIBS"
  else
    q gh pr list --repo "$REPO" --author "$AUTHOR" --state all --limit "$SIB_MAX" \
      --search "created:$RANGE" --json number,title,state,createdAt,files >"$SIBS"
  fi

  jq -rn --slurpfile M "$META" --slurpfile F "$FILES" --slurpfile E "$EVENTS" --slurpfile S "$SIBS" \
    --argjson fresh "$FRESH" --argjson sibmax "$SIB_MAX" \
    --argjson allow "$(jq -n --arg p "$POK" --arg s "$SOK" --arg pt "$ORG/$PRODUCT_TEAM" --arg st "$ORG/$SDK_TEAM" \
      '{"product-code-checked": {ok: $p, team: $pt}, "sdk-code-checked": {ok: $s, team: $st}}')" '
    $M[0] as $m | $F[0] as $f | $E[0] as $ev | $S[0] as $sibs |
    def docpage: test("^src/content/docs/.*\\.mdx?$");
    def sdkpage: test("^src/content/docs/developer-tools/sdks/");
    def dir: sub("/[^/]+$"; "");
    def lines($re): [(.patch // "") | split("\n")[] | select(test($re))];
    def added: lines("^\\+(?!\\+\\+)");
    def removed: lines("^-(?!--)");
    def heading: test("^[+-]\\s{0,3}#{1,6}\\s");
    def step: test("^[+-]\\s*\\d+\\.\\s");
    def image: test("imagedelivery\\.net|!\\[|<Image|\\.(png|jpe?g|webp|gif|svg)\\b"; "i");
    def link: test("\\]\\(|href=");
    # Wording where a wrong claim costs a customer money, access or data.
    def money: test("\\b(charg(e|ed|es|ing)|refund(s|ed)?|credits?|prorat\\w*|invoices?|billing|payments?|pric(e|es|ing)|subscriptions?|trials?|annual(ly)?|monthly|metered)\\b"; "i");
    def perms: test("\\b(roles?|permissions?|owners?|admins?|read-only|can (view|edit|open)|can.t (view|edit|open))\\b"; "i");
    def irrev: test("(can.t|cannot) be (undone|reversed|recovered)|\\bpermanent(ly)?\\b|\\birreversib\\w*|\\bdelet(e|es|ed|ing)\\b"; "i");
    # Risky topics: a changed claim here is lv5 at least (typo and formatting
    # fixes aside). The list is not complete, so the skill still reads the diff.
    def access: [scan("(?i)\\b(scim|sso|single sign-on|saml|directory sync|(?:de)?provision\\w*|mfa|multi-factor|two-factor|passkeys?|enterprise connections?|passwords?|sessions?|tokens?|api keys?|secrets?|custom domains?|data regions?)\\b")[0] | ascii_downcase];
    # Wording about losing access: the lv6 hint. A mention of SSO or MFA alone
    # is not enough, because plan pages and setup guides mention them often.
    def losing: [scan("(?i)\\b(lose access|lost access|locked out|lock(?:s|ed)? (?:\\w+ ){1,3}out|no longer (?:sign in|access)|(?:can.t|cannot|unable to) sign in)\\b")[0] | ascii_downcase];
    # Third-party products whose own console or docs a reader must follow.
    def external: [scan("(?i)\\b(google cloud|gcp|google workspace|azure|entra|microsoft|aws|amazon|cognito|okta|auth0|clerk|cloudflare|vercel|netlify|stripe|apple developer|app store connect|firebase|github|gitlab|bitbucket|slack|twilio|sendgrid|mailgun|postmark|resend|ses|salesforce|hubspot|supabase|prisma|zapier|onelogin|ping identity|jumpcloud|linkedin|facebook|meta|twitter|discord)\\b")[] | ascii_downcase] ;
    def when: sub("\\.\\d+Z$"; "Z") | sub("T"; " ") | sub(":\\d\\dZ$"; "Z");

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
    | ([$doclines[] | select(image | not)]) as $text
    | ([$text[] | select(money)] | length) as $money
    | ([$text[] | select(perms)] | length) as $perms
    | ([$text[] | select(irrev)] | length) as $irrev
    | ($money + $perms + $irrev) as $risk
    | ([$text[] | access[]] | unique) as $access
    | ([$text[] | losing[]] | unique) as $losing
    | ([$docs[] | .add[]] | join("\n") | external | unique) as $ext
    # Mentions inside numbered steps suggest the reader works in that product.
    | ([$docs[] | .add[] | select(step)] | join("\n") | external | unique) as $extsteps
    | ([$docs[] | select(.status == "added")] | length) as $newdocs
    | ([$docs[] | select(.sdk)] | length) as $sdkdocs
    | ([$docs[] | .additions + .deletions] | add // 0) as $docchurn
    | ([$labels[] | select(test("^lv[1-6]$"))]) as $lvs
    | def lastadd($l): [$ev[] | select(.event == "labeled" and .label == $l)] | max_by(.at);
      # Who added a code-checked label, and whether they are allowed to.
      def who($l):
        $allow[$l] as $a | (lastadd($l).by // "") as $by
        | if $a == null then ""
          elif $by == "" then "; added by: unknown, so it lowers nothing"
          elif $a.ok == "yes" then "; added by \($by), allowed (\($a.team))"
          elif $a.ok == "no" then "; added by \($by), NOT ALLOWED (not in \($a.team)), so it lowers nothing"
          else "; added by \($by), allowed: unknown (cannot read \($a.team)), so it lowers nothing" end;
      def label_line($l):
        if $fresh[$l] == null then empty
        else $fresh[$l] as $v | (lastadd($l).at) as $t
          | "\($l) (added \(if $t then $t | when else "at an unknown time" end)\(if $v.checked then " at \($v.checked[0:8])" else "" end); "
            + (if $v.state == "fresh" then "\($v.note): fresh"
               elif $v.state == "stale" then "STALE: \($v.note)\(if $v.last then ", last \($v.last | when)" else "" end)"
               else "freshness UNKNOWN: \($v.note)" end)
            + who($l) + ")"
        end;
    ([label_line("product-code-checked"), label_line("sdk-code-checked")]) as $checklines
    | ([$lvs[] | label_line(.)]) as $lvfresh
    # Related PRs: shared doc folder, created within 14 days either side.
    | ([$docs[] | .filename | dir] | unique) as $dirs
    | ($m.createdAt | fromdateiso8601) as $created
    | ([$sibs[] | select(.number != $m.number)
        | select(((.createdAt | fromdateiso8601) - $created) | fabs <= 14*86400)]) as $near
    | ([$near[] | . as $s
        | ([$s.files[]?.path | select(docpage) | dir] | unique) as $sd
        | select(any($sd[]; . as $d | $dirs | index($d)))
        | "#\(.number) (\(.state | ascii_downcase)) \(.title)"]) as $related
    # gh lists at most 100 files per PR, and the search at most $sibmax PRs.
    | (($sibs | length) >= $sibmax or any($near[]; (.files | length) >= 100)) as $sibcut
    | ([($m.body // "") | scan("(?<![\\w/])#(\\d{2,5})\\b")[0] | tonumber | select(. != $m.number)] | unique) as $refs
    # Mechanical starting point only; the skill decides the final level.
    | (if ($losing | length) > 0 then "lv6? (changed lines say \($losing | map("\"" + . + "\"") | join(", ")); lv5 if a risky change can be tried in a test business, lower if it is not a risky change)"
       elif $newdocs > 0 then "lv5 (new doc page)"
       elif ($extsteps | length) > 0 then "lv5? (added steps mention \($extsteps | join(", ")); check whether readers work in that product)"
       elif $sdkdocs > 0 then "lv4 (SDK pages changed; lv5 or lv6 only for a risky change that is not part of setting up the SDK)"
       elif ($docs | length) > 0 and ($risk > 0 or ($access | length) > 0) then "lv5? (changed lines mention money, permissions, irreversible actions or access features; only if a mistake could directly lock people out, expose or lose data, or cost money; otherwise the normal level)"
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
      "current level: \(if ($lvs | length) == 0 then "none" elif ($lvs | length) == 1 then $lvfresh[0] else "SEVERAL: \($lvs | join(", "))" end)",
      "level history: \([$ev[] | select(.label | test("^lv[1-6]$")) | "\(if .event == "labeled" then "+" else "-" end)\(.label) \(.at | when) by \(.by // "unknown")"] | if length > 0 then join(", ") else "none" end)",
      "code-checked labels: \(if ($checklines | length) > 0 then ($checklines | join("; ")) else "none" end)",
      "files: \($files | length) (\($docs | length) doc page(s), \($newdocs) new, \($sdkdocs) SDK; \($other | length) other)",
      ($files[] | "  \(.status | .[0:3]) +\(.additions)/-\(.deletions)  \(.filename)\(if .previous_filename then "  (from \(.previous_filename))" else "" end)\(if .patch == null and .status != "removed" then "  [no patch: binary or too large]" else "" end)"),
      "doc lines changed: \($docchurn)   heading lines: \($headings)   step lines: \($steps)   image lines: \($images)   link lines: \($links)",
      "risk wording in changed doc lines: money \($money), permissions \($perms), irreversible \($irrev)",
      "access features in changed doc lines: \(if ($access | length) > 0 then ($access | join(", ")) else "none" end)",
      "third-party mentions in added doc lines: \(if ($ext | length) > 0 then ($ext | join(", ")) else "none" end)\(if ($extsteps | length) > 0 then "   (in steps: \($extsteps | join(", ")))" else "" end)",
      "related PRs (same author, same doc folder, within 14 days): \(if ($related | length) > 0 then ($related | join("; ")) else "none" end)\(if $sibcut then "   INCOMPLETE: GitHub cut the list short, check for siblings by hand" else "" end)",
      "PRs referenced in body: \(if ($refs | length) > 0 then ($refs | map("#\(.)") | join(", ")) else "none" end)",
      "starting point: \($hint)",
      "body: \(($m.body // "") | gsub("<!--[\\s\\S]*?-->"; "") | gsub("\\s+"; " ") | .[0:500] | if . == "" or . == " " then "(empty)" else . end)"'

  # Internal references and UI terms. The body and every commit message are
  # public, so both are searched. HTML comments in the body count too: they
  # don't render, but anyone can read them in the source.
  EVID=$(jq -c -n --arg names "$NAMES" --slurpfile M "$META" --slurpfile F "$FILES" --slurpfile C "$COMMITS" '
    $M[0] as $m | $F[0] as $f |
    (($m.body // "") + "\n"
      + ([$C[0].commits[] | "\(.messageHeadline)\n\(.messageBody)"] | join("\n"))) as $b
    | {
        names: (if $names == "" then [] else [$b | ascii_downcase | match($names; "g").string] | unique | .[0:10] end),
        # Quoted paths and file names. is_internal_path decides which count.
        paths: ([$b | scan("`([A-Za-z0-9_.\\[][A-Za-z0-9_./\\[\\]-]*)`")[0] | select(test("/|\\.[A-Za-z0-9]+$"))]
                | unique | .[0:40]),
        # Any 7-40 character hex token with a digit and a letter, quoted or
        # not: "see 0123abcd45" in a commit message counts.
        shas: ([$b | scan("(?<![0-9A-Za-z/])([0-9a-f]{7,40})(?![0-9A-Za-z])")[0]
                | select(test("[0-9]") and test("[a-f]"))] | unique | .[0:20]),
        # Without a clone, only tokens that read as a commit.
        named_shas: ([$b | scan("(?i)\\b(?:commit|branch|kinde)\\s+@?\\s*([0-9a-f]{7,40})\\b")[0]] | unique),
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
  CPATHS=$(jq -r '.paths[]' <<<"$EVID")
  CSHAS=$(jq -r '.shas[]' <<<"$EVID")
  NSHAS=$(jq -r '.named_shas | join(" ")' <<<"$EVID")
  PNAMES=$(jq -r '.names | join(", ")' <<<"$EVID")
  UI=$(jq -r '.ui[]' <<<"$EVID")
  LEAKS=""
  if [ "$KINDE_OK" = 1 ] && [ -n "$CPATHS" ]; then
    [ -s "$TREE" ] || git -C "$KINDE_REPO" ls-tree -r -t --name-only "$KINDE_REF" >"$TREE"
    while IFS= read -r pth; do
      if is_internal_path "$pth"; then LEAKS="$LEAKS $pth"; fi
    done <<<"$CPATHS"
  fi
  if [ "$KINDE_OK" = 1 ] && [ -n "$CSHAS" ]; then
    # A docs or SDK commit isn't in the product clone, so it isn't flagged.
    while IFS= read -r sha; do
      if git -C "$KINDE_REPO" cat-file -e "$sha^{commit}" 2>/dev/null; then LEAKS="$LEAKS commit:$sha"; fi
    done <<<"$CSHAS"
  elif [ -n "$NSHAS" ]; then
    for sha in $NSHAS; do LEAKS="$LEAKS commit?:$sha"; done
  fi
  [ -n "$PNAMES" ] && LEAKS="$LEAKS names:[$PNAMES]"
  echo "public-repo check:"
  if [ -n "$LEAKS" ]; then
    echo "  INTERNAL REFERENCES in description or commit messages (needs redaction):$LEAKS"
  elif [ "$KINDE_OK" = 1 ]; then
    echo "  internal references: none found"
  else
    echo "  internal references: none obvious (no product clone: bare commit hashes, paths and names not checked)"
  fi
  if [ "$(jq .complete "$COMMITS")" != true ]; then
    echo "  INCOMPLETE: GitHub did not return every commit message, check the rest by hand"
  fi
  if [ "$KINDE_OK" = 1 ]; then
    if [ -n "$UI" ]; then
      pat="$WORK/ui-terms"; printf '%s\n' "$UI" >"$pat"
      # Not dot folders or Markdown: tool settings and notes aren't the product's UI.
      hits=$(git -C "$KINDE_REPO" grep -h -o -F -f "$pat" "$KINDE_REF" -- ':(exclude).*' ':(exclude)*.md' 2>/dev/null | sort -u || true)
      n=0; ok=0; misses=""
      while IFS= read -r u; do
        n=$((n+1))
        if grep -qxF -- "$u" <<<"$hits"; then ok=$((ok+1)); else misses="$misses$u"$'\n'; fi
      done <<<"$UI"
      # The product often builds a label from a template and a parameter
      # ('Yes, I definitely want to ' || lower(action)), so a whole-string
      # search misses it. For each miss, look for a run of 2+ words covering
      # at least half of it, all in one search; a hit means "built from
      # pieces, check by hand", not "found".
      parts=""; miss=""
      if [ -n "$misses" ]; then
        chunks="$WORK/ui-chunks"
        awk 'NF >= 3 { for (len = NF - 1; len >= 2; len--) for (s = 1; s + len - 1 <= NF; s++) {
               c = $s; for (i = s + 1; i < s + len; i++) c = c " " $i
               if (2 * length(c) >= length($0)) print c } }' <<<"$misses" | sort -u >"$chunks"
        chits=""
        [ -s "$chunks" ] && chits=$(git -C "$KINDE_REPO" grep -h -o -F -f "$chunks" "$KINDE_REF" -- ':(exclude).*' ':(exclude)*.md' 2>/dev/null | sort -u || true)
        while IFS= read -r u; do
          [ -n "$u" ] || continue
          found=""
          if [ -n "$chits" ]; then
            # The chunks of every term are searched together, so check the
            # half-length rule again: this one may come from a shorter term.
            while IFS= read -r c; do
              [ $((2 * ${#c})) -ge ${#u} ] || continue
              case " $u " in *" $c "*) found=1; break ;; esac
            done <<<"$chits"
          fi
          if [ -n "$found" ]; then parts="$parts \"$u\""; else miss="$miss \"$u\""; fi
        done <<<"$misses"
      fi
      echo "  bold UI terms in added lines found in the product: $ok/$n${parts:+; in pieces (built from a template, check by hand):$parts}${miss:+; not found:$miss}"
    else
      echo "  bold UI terms in added lines: none"
    fi
  else
    echo "  bold UI terms: not checked (no product clone)"
  fi
  echo
done
