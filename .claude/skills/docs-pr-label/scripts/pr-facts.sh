#!/usr/bin/env bash
# Gather the facts needed to pick a review level (lv1-lv6) for docs PRs:
# which files changed and how, whether pages are new, SDK pages, heading and
# step changes, screenshot changes, third-party products mentioned, wording
# about money, permissions, irreversible actions or losing access, and related
# PRs that change the same pages' neighbours. It also reports the code-checked
# labels (product-code-checked, sdk-code-checked), whether commits landed after
# them and whether the person who added each one is allowed to, and flags
# internal product references in the public description or commit messages.
# Read-only: it never changes a PR or the local clone.
#
# Usage: pr-facts.sh [--repo owner/repo] [--all] [PR_NUMBER ...]
#   --repo  defaults to kinde-oss/documentation
#   --all   with no PR numbers, include open PRs that already have one lv label
#   PR numbers given: report exactly those PRs, whatever their labels.
#   No PR numbers: every open, non-draft PR without exactly one lv label.
#   Dependabot PRs are always skipped: they are handled elsewhere.
#   KINDE_REPO (env) is the local kinde clone used for the UI-term hint and the
#   internal-reference check. Without it: the kinde clone the script sits in or
#   is run from, then a kinde folder next to that repo, then
#   ~/Kinde-codebases/kinde. Checks use its origin/master as last fetched.
#   PRODUCT_CHECKERS_TEAM and SDK_CHECKERS_TEAM (env) name the org teams whose
#   members may add product-code-checked and sdk-code-checked. They default to
#   giants-kinde and sdk-engineers.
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
EVENTS="$WORK/events.json"
SIBS="$WORK/siblings.json"
TEAMS="$WORK/teams"
: >"$TEAMS"
TREE="$WORK/kinde-tree"

# Run gh quietly: its stderr hints only show when the command fails.
q() {
  local err="$WORK/err" out
  if ! out=$("$@" 2>"$err"); then cat "$err" >&2; return 1; fi
  printf '%s\n' "$out"
}

# Is LOGIN an active member of org team TEAM? Prints yes, no or unknown.
# unknown means the signed-in account can't read the team, for example an
# account outside the org. Answers are cached for the run.
cached() { awk -v k="$1" 'index($0, k " ") == 1 { print $NF; exit }' "$TEAMS"; }
in_team() {
  local team="$1" login="$2" ans
  ans=$(cached "$team $login")
  if [ -z "$ans" ]; then
    if [ "$(gh api "orgs/$ORG/teams/$team/memberships/$login" --jq .state 2>/dev/null)" = active ]; then
      ans=yes
    else
      # Not a member, or the team can't be read. Check that once per team.
      ans=$(cached "$team -")
      if [ -z "$ans" ]; then
        if gh api "orgs/$ORG/teams/$team" --silent 2>/dev/null; then ans=no; else ans=unknown; fi
        echo "$team - $ans" >>"$TEAMS"
      fi
    fi
    echo "$team $login $ans" >>"$TEAMS"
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

REPO="kinde-oss/documentation"
PRODUCT_TEAM="${PRODUCT_CHECKERS_TEAM:-giants-kinde}"
SDK_TEAM="${SDK_CHECKERS_TEAM:-sdk-engineers}"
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
if git -C "$KINDE_REPO" rev-parse -q --verify origin/master >/dev/null 2>&1; then
  KINDE_OK=1
  echo "== UI-term and internal-reference checks use $KINDE_REPO origin/master @ $(git -C "$KINDE_REPO" log -1 --format='%h, committed %cs' origin/master)"
else
  KINDE_OK=0
  echo "== No kinde clone with origin/master at $KINDE_REPO: UI terms aren't checked, and only obvious internal references are flagged"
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
  # GitHub lets anyone with triage access add any label, so a code-checked
  # label counts only when a member of the matching team added it.
  POK=$(label_ok product-code-checked "$PRODUCT_TEAM")
  SOK=$(label_ok sdk-code-checked "$SDK_TEAM")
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

  jq -rn --slurpfile M "$META" --slurpfile F "$FILES" --slurpfile E "$EVENTS" --slurpfile S "$SIBS" \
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
    # Features where a wrong step can lock users out or expose data.
    def access: [scan("(?i)\\b(scim|sso|single sign-on|saml|directory sync|(?:de)?provision\\w*|mfa|multi-factor|two-factor|passkeys?|enterprise connections?)\\b")[0] | ascii_downcase];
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
    | def lastadd($l): [$ev[] | select(.event == "labeled" and .label == $l)] | max_by(.at);
      def after($t): [$cdates[] | select(. > $t)];
      # Who added a code-checked label, and whether they are allowed to.
      def who($l):
        $allow[$l] as $a | (lastadd($l).by // "") as $by
        | if $a == null then ""
          elif $by == "" then "; added by: unknown, so it lowers nothing"
          elif $a.ok == "yes" then "; added by \($by), allowed (\($a.team))"
          elif $a.ok == "no" then "; added by \($by), NOT ALLOWED (not in \($a.team)), so it lowers nothing"
          else "; added by \($by), allowed: unknown (cannot read \($a.team)), so it lowers nothing" end;
      def freshness($l):
        if ($labels | index($l)) == null then empty
        else lastadd($l).at as $t
          | if $t == null then "\($l) (when added: unknown\(who($l)))"
            else after($t) as $a
              | "\($l) (added \($t | when); "
                + (if ($a | length) == 0 then "no commits since: fresh"
                   else "STALE: \($a | length) commit(s) since, last \($a | max | when)" end)
                + who($l) + ")"
            end
        end;
    ([freshness("product-code-checked"), freshness("sdk-code-checked")]) as $checked
    | ([$lvs[] | freshness(.)]) as $lvfresh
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
    | (if ($losing | length) > 0 then "lv6? (changed lines say \($losing | map("\"" + . + "\"") | join(", ")); check whether a wrong step locks users out; lv5 at least if steps or access claims changed, lv1 if the change is mechanical)"
       elif $newdocs > 0 then "lv5 (new doc page)"
       elif ($extsteps | length) > 0 then "lv5? (added steps mention \($extsteps | join(", ")); check whether readers work in that product)"
       elif $sdkdocs > 0 then "lv4 (SDK pages changed)"
       elif ($docs | length) >= 2 then "lv3? (several doc pages; lv1 if every page only gets the same mechanical fix)"
       elif ($docs | length) == 1 and ($headings > 0 or $steps > 0 or $docchurn > 20) then "lv2 (one page, structure, steps or a sizeable rewrite)"
       elif ($docs | length) == 1 and $risk > 0 then "lv1? (one small change, but it touches money, permission or irreversible wording; lv2 if a claim changed)"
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
      "code-checked labels: \(if ($checked | length) > 0 then ($checked | join("; ")) else "none" end)",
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
  EVID=$(jq -c -n --slurpfile M "$META" --slurpfile F "$FILES" '
    $M[0] as $m | $F[0] as $f |
    (($m.body // "" | gsub("<!--[\\s\\S]*?-->"; "")) + "\n"
      + ([$m.commits[]? | "\(.messageHeadline)\n\(.messageBody)"] | join("\n"))) as $b
    | {
        gitea: ([$b | scan("(?i)gitea\\.kinde[^\\s)`>]*|\\bgitea\\b|\\bkinde/kinde\\b(?!-)")] | unique | .[0:10]),
        paths: ([$b | scan("`((?:app|tools|server|packages)/[A-Za-z0-9_./\\[\\]-]+|[A-Za-z0-9_./-]+\\.(?:roast|go|sql))`")[0]]
                | map(sub("[.,:;)]+$"; "")) | unique | .[0:20]),
        # Any 7-40 character hex token with a digit and a letter, quoted or
        # not: "master 0123abcd45" in a commit message counts.
        shas: ([$b | scan("(?<![0-9A-Za-z/])([0-9a-f]{7,40})(?![0-9A-Za-z])")[0]
                | select(test("[0-9]") and test("[a-f]"))] | unique | .[0:20]),
        # Without a clone, only tokens that read as a kinde commit.
        named_shas: ([$b | scan("(?i)\\b(?:master|kinde|commit)\\s+@?\\s*([0-9a-f]{7,40})\\b")[0]] | unique),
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
  GITEA=$(jq -r '.gitea | join(", ")' <<<"$EVID")
  UI=$(jq -r '.ui[]' <<<"$EVID")
  LEAKS=""
  if [ -n "$CPATHS" ]; then
    if [ "$KINDE_OK" = 1 ]; then
      [ -s "$TREE" ] || git -C "$KINDE_REPO" ls-tree -r -t --name-only origin/master >"$TREE"
    fi
    while IFS= read -r pth; do
      case "$pth" in
        app/*|*.roast) LEAKS="$LEAKS $pth" ;;
        # Whole path or whole trailing segments only, so an SDK file such as
        # client.go doesn't match app/.../kinde_client.go.
        *) if [ "$KINDE_OK" = 1 ] && awk -v p="${pth%/}" '$0 == p || substr($0, length($0) - length(p)) == "/" p { f = 1; exit } END { exit !f }' "$TREE"; then LEAKS="$LEAKS $pth"; fi ;;
      esac
    done <<<"$CPATHS"
  fi
  if [ "$KINDE_OK" = 1 ] && [ -n "$CSHAS" ]; then
    # A docs or SDK commit isn't in the kinde clone, so it isn't flagged.
    while IFS= read -r sha; do
      if git -C "$KINDE_REPO" cat-file -e "$sha^{commit}" 2>/dev/null; then LEAKS="$LEAKS commit:$sha"; fi
    done <<<"$CSHAS"
  elif [ -n "$NSHAS" ]; then
    for sha in $NSHAS; do LEAKS="$LEAKS commit?:$sha"; done
  fi
  [ -n "$GITEA" ] && LEAKS="$LEAKS gitea:[$GITEA]"
  echo "public-repo check:"
  if [ -n "$LEAKS" ]; then
    echo "  INTERNAL REFERENCES in description or commit messages (needs redaction):$LEAKS"
  elif [ "$KINDE_OK" = 1 ]; then
    echo "  internal references: none found"
  else
    echo "  internal references: none obvious (no kinde clone: bare commit hashes and other paths not checked)"
  fi
  if [ "$KINDE_OK" = 1 ]; then
    if [ -n "$UI" ]; then
      pat="$WORK/ui-terms"; printf '%s\n' "$UI" >"$pat"
      hits=$(git -C "$KINDE_REPO" grep -h -o -F -f "$pat" origin/master -- app 2>/dev/null | sort -u || true)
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
        [ -s "$chunks" ] && chits=$(git -C "$KINDE_REPO" grep -h -o -F -f "$chunks" origin/master -- app 2>/dev/null | sort -u || true)
        while IFS= read -r u; do
          [ -n "$u" ] || continue
          found=""
          if [ -n "$chits" ]; then
            while IFS= read -r c; do
              case " $u " in *" $c "*) found=1; break ;; esac
            done <<<"$chits"
          fi
          if [ -n "$found" ]; then parts="$parts \"$u\""; else miss="$miss \"$u\""; fi
        done <<<"$misses"
      fi
      echo "  bold UI terms in added lines found in kinde app/: $ok/$n${parts:+; in pieces (built from a template, check by hand):$parts}${miss:+; not found:$miss}"
    else
      echo "  bold UI terms in added lines: none"
    fi
  else
    echo "  bold UI terms: not checked (no kinde clone)"
  fi
  echo
done
