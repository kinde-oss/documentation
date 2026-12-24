#!/usr/bin/env bash
# Gather the facts needed to pick a review level (lv1-lv6) for docs PRs:
# which files changed and how, whether pages are new, SDK pages, heading and
# step changes, screenshot changes, third-party products mentioned, wording
# about money, permissions or irreversible actions, and related PRs that
# change the same pages' neighbours. It also reports the code-checked labels
# (product-code-checked, sdk-code-checked) and whether commits landed after
# them, who set each label, the approvals given on earlier heads, and flags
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
REVIEWS="$WORK/reviews.json"
TREE="$WORK/kinde-tree"
DOCS_TREE="$WORK/docs-tree"

# Run gh quietly: its stderr hints only show when the command fails.
q() {
  local err="$WORK/err" out
  if ! out=$("$@" 2>"$err"); then cat "$err" >&2; return 1; fi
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

# Current level labels and their wording, read live so a reworded label needs
# no edit here.
echo "== Review-level labels in $REPO"
q gh label list --repo "$REPO" --limit 300 --json name,description \
  | jq -r '.[] | select(.name | test("^(lv[1-6]|urgent|product-code-checked|sdk-code-checked)$")) | "  \(.name): \(.description // "")"' | sort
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
  q gh pr view "$N" --repo "$REPO" --json number,title,url,author,body,labels,isDraft,state,headRefOid,headRefName,createdAt,commits >"$META"
  if jq -e '(.author.login | test("dependabot"; "i")) or (.headRefName | startswith("dependabot/"))' "$META" >/dev/null; then
    echo "== PR #$N: skipped, Dependabot PR (handled elsewhere)"
    echo
    continue
  fi
  q gh api --paginate "repos/$REPO/pulls/$N/files?per_page=100" --jq '.[]' | jq -s -c . >"$FILES"
  q gh api --paginate "repos/$REPO/issues/$N/events?per_page=100" \
    --jq '.[] | select(.event == "labeled" or .event == "unlabeled") | {event, label: .label.name, at: .created_at, by: .actor.login}' \
    | jq -s -c . >"$EVENTS"
  q gh api --paginate "repos/$REPO/pulls/$N/reviews?per_page=100" \
    --jq '.[] | {id, user: .user.login, state, commit: .commit_id, at: .submitted_at}' \
    | jq -s -c . >"$REVIEWS"
  # Related PRs: same author, created within 14 days either side, sharing a
  # doc folder with this PR. Doc refreshes are often split one page per PR,
  # and the pages still have to agree.
  SINCE=$(jq -r '.createdAt | fromdateiso8601 - 14*86400 | strftime("%Y-%m-%d")' "$META")
  AUTHOR=$(jq -r '.author.login' "$META")
  if [[ "$AUTHOR" == app/* ]]; then
    echo '[]' >"$SIBS"
  else
    q gh pr list --repo "$REPO" --author "$AUTHOR" --state all --limit 50 \
      --search "created:>=$SINCE" --json number,title,state,createdAt,files >"$SIBS"
  fi

  jq -rn --slurpfile M "$META" --slurpfile F "$FILES" --slurpfile E "$EVENTS" --slurpfile S "$SIBS" --slurpfile R "$REVIEWS" '
    $M[0] as $m | $F[0] as $f | $E[0] as $ev | $S[0] as $sibs | $R[0] as $reviews |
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
    # Freshness: commits whose committer date is after the label was last
    # added. A label set before later commits describes an older revision.
    # Merges from the base branch leave what the PR says unchanged, so skip them.
    | ([$m.commits[]? | select(.messageHeadline | test("^Merge (remote-tracking )?branch ") | not)
        | .committedDate]) as $cdates
    | def added($l): ([$ev[] | select(.event == "labeled" and .label == $l)] | max_by(.at));
      def after($t): [$cdates[] | select(. > $t)];
      def freshness($l):
        if ($labels | index($l)) == null then empty
        else added($l) as $e | $e.at as $t | " by \($e.by // "unknown")" as $by
          | if $t == null then "\($l) (when added: unknown)"
            else after($t) as $a
              | if ($a | length) == 0 then "\($l) (added \($t | when)\($by); no commits since: fresh)"
                else "\($l) (added \($t | when)\($by); STALE: \($a | length) commit(s) since, last \($a | max | when))" end
            end
        end;
    ([freshness("product-code-checked"), freshness("sdk-code-checked")]) as $checked
    | ([$lvs[] | freshness(.)]) as $lvfresh
    # Approvals on earlier heads: the latest decisive review per reviewer, when
    # it is an approval of a commit other than the head. A dismissal (GitHub
    # marks the review DISMISSED) counts as decisive, so it never brings back
    # an older approval by the same reviewer. The diff since each one is graded alone.
    | ([$reviews[] | select(.state == "APPROVED" or .state == "CHANGES_REQUESTED" or .state == "DISMISSED")]
        | group_by(.user) | map(max_by(.at))
        | map(select(.state == "APPROVED" and .commit != $m.headRefOid)) | sort_by(.at)
        | map("review \(.id) by \(.user // "unknown") at \(.commit) (\(.at | when))")) as $oldapprovals
    # Related PRs: shared doc folder, created within 14 days either side.
    | ([$docs[] | .filename | dir] | unique) as $dirs
    | ($m.createdAt | fromdateiso8601) as $created
    | ([$sibs[] | select(.number != $m.number)
        | select(((.createdAt | fromdateiso8601) - $created) | fabs <= 14*86400)
        | . as $s
        | ([$s.files[]?.path | select(docpage) | dir] | unique) as $sd
        | select(any($sd[]; . as $d | $dirs | index($d)))
        | "#\(.number) (\(.state | ascii_downcase)) \(.title)"]) as $related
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
      "code-checked labels: \(if ($checked | length) > 0 then ($checked | join("; ")) else "none" end)",
      "approvals on earlier heads: \(if ($oldapprovals | length) > 0 then ($oldapprovals | join("; ")) else "none" end)",
      "files: \($files | length) (\($docs | length) doc page(s), \($newdocs) new, \($sdkdocs) SDK; \($other | length) other)",
      ($files[] | "  \(.status | .[0:3]) +\(.additions)/-\(.deletions)  \(.filename)\(if .previous_filename then "  (from \(.previous_filename))" else "" end)\(if .patch == null and .status != "removed" then "  [no patch: binary or too large]" else "" end)"),
      "doc lines changed: \($docchurn)   heading lines: \($headings)   step lines: \($steps)   image lines: \($images)   link lines: \($links)",
      "risk wording in changed doc lines: money \($money), permissions \($perms), irreversible \($irrev)",
      "access features in changed doc lines: \(if ($access | length) > 0 then ($access | join(", ")) else "none" end)",
      "third-party mentions in added doc lines: \(if ($ext | length) > 0 then ($ext | join(", ")) else "none" end)\(if ($extsteps | length) > 0 then "   (in steps: \($extsteps | join(", ")))" else "" end)",
      "related PRs (same author, same doc folder, within 14 days): \(if ($related | length) > 0 then ($related | join("; ")) else "none" end)",
      "PRs referenced in body: \(if ($refs | length) > 0 then ($refs | map("#\(.)") | join(", ")) else "none" end)",
      "starting point: \($hint)",
      "body: \(($m.body // "") | gsub("<!--[\\s\\S]*?-->"; "") | gsub("\\s+"; " ") | .[0:500] | if . == "" or . == " " then "(empty)" else . end)"'

  # Internal references and UI terms. The body and every commit message are
  # public, so both are searched.
  EVID=$(jq -c -n --arg names "$NAMES" --slurpfile M "$META" --slurpfile F "$FILES" '
    $M[0] as $m | $F[0] as $f |
    (($m.body // "" | gsub("<!--[\\s\\S]*?-->"; "")) + "\n"
      + ([$m.commits[]? | "\(.messageHeadline)\n\(.messageBody)"] | join("\n"))) as $b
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
  if [ "$KINDE_OK" = 1 ]; then
    if [ -n "$UI" ]; then
      pat="$WORK/ui-terms"; printf '%s\n' "$UI" >"$pat"
      # Not dot folders or Markdown: tool settings and notes aren't the product's UI.
      hits=$(git -C "$KINDE_REPO" grep -h -o -F -f "$pat" "$KINDE_REF" -- ':(exclude).*' ':(exclude)*.md' 2>/dev/null | sort -u || true)
      n=0; ok=0; miss=""
      while IFS= read -r u; do
        n=$((n+1))
        if grep -qxF -- "$u" <<<"$hits"; then ok=$((ok+1)); else miss="$miss \"$u\""; fi
      done <<<"$UI"
      echo "  bold UI terms in added lines found in the product: $ok/$n${miss:+; not found:$miss}"
    else
      echo "  bold UI terms in added lines: none"
    fi
  else
    echo "  bold UI terms: not checked (no product clone)"
  fi
  echo
done
