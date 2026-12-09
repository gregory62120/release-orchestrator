import { normalizeSubject, type Analysis } from './analysis';
import { ROLES, type ParsedGraph, type Role, type RoleBranches } from './models';
import { VERDICT_LABEL } from './verdict';

/** Les cherry-picks à faire sur une branche d'un projet. */
export interface PickTarget {
  path: string;
  /** Chemin du projet depuis le dossier choisi (`.` si le dossier est lui-même le projet). */
  dir: string;
  role: Role;
  branch: string;
  /** Du plus ancien au plus récent. */
  commits: PickCommit[];
}

export interface PickCommit {
  id: string;
  subject: string;
  /** Précision issue de la comparaison de contenu. */
  note?: string;
  /** À vérifier à la main : non coché par défaut. */
  unsure?: boolean;
  /** La version d'un pom diffère : le choix est proposé. */
  versionChoice?: boolean;
  /** Choix fait : prendre la version du commit plutôt que garder celle de la cible. */
  takeVersion?: boolean;
}

export const pickKey = (t: PickTarget, id: string) => `${t.path}|${t.role}|${id}`;

export function pickTargets(
  path: string,
  dir: string,
  graph: ParsedGraph,
  selection: RoleBranches,
  analysis: Analysis,
): PickTarget[] {
  return ROLES.filter((role) => analysis.todo[role].length).map((role) => {
    // Un même message présent sur plusieurs branches sources ne doit être appliqué qu'une fois.
    // Quand le contenu est connu, deux commits ne sont des doublons que si leur diff est identique.
    const verdicts = new Map(
      analysis.sources.flatMap((s) =>
        s.checks.flatMap((c) => c.targets.filter((t) => t.role === role).map((t) => [c.commit.id, t.verdict] as const)),
      ),
    );
    const unique = new Map<string, PickCommit>();
    for (const { id, subject } of analysis.todo[role]) {
      const verdict = verdicts.get(id);
      const key = verdict?.patch ?? normalizeSubject(subject);
      if (unique.has(key)) continue;
      const note = verdict && verdict.kind !== 'missing' ? VERDICT_LABEL[verdict.kind] : undefined;
      unique.set(key, { id, subject, note, unsure: verdict?.kind === 'differs' || verdict?.kind === 'version', versionChoice: verdict?.versionChoice });
    }
    // Une branche distante (`origin/x`) ne peut pas recevoir de commit : on vise la branche locale.
    const remote = graph.branches.find((b) => b.name === selection[role])?.remote;
    const branch = remote ? selection[role].replace(/^[^/]+\//, '') : selection[role];
    return { path, dir, role, branch, commits: [...unique.values()] };
  });
}

/** Protège une valeur pour bash : les noms et messages viennent des dépôts. */
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Pousse une branche après confirmation dans le terminal. Jamais de push forcé. */
const PUSH_FUNCTION = `push() {
  local repo=$1 branch=$2 remote target range answer
  echo
  echo "=== Push $repo : $branch"
  remote=$(git -C "$ROOT/$repo" config "branch.$branch.remote" || echo origin)
  target=$(git -C "$ROOT/$repo" config "branch.$branch.merge" || echo "refs/heads/$branch")
  if [ "$remote" = . ] || ! git -C "$ROOT/$repo" remote get-url "$remote" >/dev/null 2>&1; then
    FAILED+=("$repo ($branch) : aucun dépôt distant, pas de push")
    return
  fi

  # On relit le distant pour montrer exactement ce qui partirait.
  if git -C "$ROOT/$repo" fetch -q "$remote" "$target"; then
    range="FETCH_HEAD..refs/heads/$branch"
    if ! git -C "$ROOT/$repo" merge-base --is-ancestor FETCH_HEAD "refs/heads/$branch"; then
      FAILED+=("$repo ($branch) : en retard sur $remote, mettez la branche à jour avant de pousser")
      return
    fi
  elif git -C "$ROOT/$repo" ls-remote --exit-code "$remote" "$target" >/dev/null 2>&1 || [ $? -ne 2 ]; then
    FAILED+=("$repo ($branch) : $remote injoignable, pas de push")
    return
  else
    echo "La branche n'existe pas encore sur $remote : elle sera créée."
    range="refs/heads/$branch --not --remotes=$remote"
  fi

  echo "Commits qui seront poussés vers $remote (\${target#refs/heads/}) :"
  git -C "$ROOT/$repo" --no-pager log --reverse --format='  %h %an : %s' $range
  answer=
  read -r -p "Pousser ? [o/N] " answer
  case $answer in
    o | O | oui) git -C "$ROOT/$repo" push "$remote" "refs/heads/$branch:$target" ||
      FAILED+=("$repo ($branch) : push refusé") ;;
    *) FAILED+=("$repo ($branch) : non poussé (pas de confirmation)") ;;
  esac
}
`;

const SCRIPT_HEADER = `#!/usr/bin/env bash
# Généré par Release Orchestrator. À lancer depuis le dossier des projets.
ROOT=$(pwd)
FAILED=()
`;

/**
 * Même règle que `pom.ts`, pour bash : quand seuls des `pom.xml` sont en conflit et que la cible a sa propre
 * version du projet ou du parent, elle la garde. Sinon le conflit reste à faire à la main.
 */
const POM_FUNCTIONS = String.raw`# Lit (mode=get) ou remplace (mode=set) le texte de l'élément désigné par want dans un pom.
pom_version() {
  awk -v mode="$1" -v want="$2" -v value="$3" '
    { s = s $0 "\n" }
    END {
      n = length(s); i = 1; depth = 0; start = 0
      while (i <= n) {
        rest = substr(s, i); lt = index(rest, "<")
        if (!lt) break
        i += lt - 1; rest = substr(s, i)
        if (substr(rest, 1, 4) == "<!--") { e = index(rest, "-->"); if (!e) break; i += e + 2; continue }
        gt = index(rest, ">"); if (!gt) break
        tag = substr(rest, 2, gt - 2); first = substr(tag, 1, 1)
        if (first == "/") {
          if (start && path == want) {
            if (mode == "get") printf "%s", substr(s, start, i - start)
            else printf "%s%s%s", substr(s, 1, start - 1), value, substr(s, i)
            found = 1; exit
          }
          depth--; sub("/?[^/]*$", "", path)
        } else if (first != "?" && first != "!" && substr(tag, length(tag)) != "/") {
          name = tag; sub("[ \t\r\n].*", "", name)
          path = depth ? path "/" name : name; depth++
          if (path == want) start = i + gt
        }
        i += gt
      }
      if (!found && mode == "set") printf "%s", s
    }' "$4"
}

# Résout le cherry-pick en cours dans $1. Échoue sans rien valider si un conflit ne relève pas des versions.
resolve_pom() {
  local dir=$1 id=$2 side=$3 files file tmp slot base ours theirs notes=
  files=$(git -C "$dir" -c core.quotepath=off diff --name-only --diff-filter=U)
  [ -n "$files" ] || return 1
  tmp=$(mktemp -d)
  while IFS= read -r file; do
    case $file in pom.xml | */pom.xml) ;; *) rm -rf "$tmp"; return 1 ;; esac
    git -C "$dir" show ":1:$file" >"$tmp/base" 2>/dev/null &&
      git -C "$dir" show ":2:$file" >"$tmp/ours" 2>/dev/null &&
      git -C "$dir" show ":3:$file" >"$tmp/theirs" 2>/dev/null || { rm -rf "$tmp"; return 1; }
    for slot in project/parent/version project/version; do
      base=$(pom_version get "$slot" "" "$tmp/base")
      ours=$(pom_version get "$slot" "" "$tmp/ours")
      theirs=$(pom_version get "$slot" "" "$tmp/theirs")
      [ -n "$base" ] && [ -n "$ours" ] && [ -n "$theirs" ] && [ "$base" != "$ours" ] || continue
      if [ "$side" = commit ] && [ "$theirs" != "$base" ]; then
        pom_version set "$slot" "$theirs" "$tmp/base" >"$tmp/new" && mv "$tmp/new" "$tmp/base"
        pom_version set "$slot" "$theirs" "$tmp/ours" >"$tmp/new" && mv "$tmp/new" "$tmp/ours"
        [ "$theirs" = "$ours" ] || notes="$notes  $id $file ($slot) : $theirs prise du commit, la cible avait $ours\\n"
        continue
      fi
      pom_version set "$slot" "$ours" "$tmp/base" >"$tmp/new" && mv "$tmp/new" "$tmp/base"
      pom_version set "$slot" "$ours" "$tmp/theirs" >"$tmp/new" && mv "$tmp/new" "$tmp/theirs"
      [ "$theirs" = "$ours" ] || [ "$theirs" = "$base" ] || notes="$notes  $id $file ($slot) : $ours conservée, le commit avait $theirs\n"
    done
    git merge-file -q -p "$tmp/ours" "$tmp/base" "$tmp/theirs" >"$tmp/merged" || { rm -rf "$tmp"; return 1; }
    cp "$tmp/merged" "$dir/$file" && git -C "$dir" add -- "$file" || { rm -rf "$tmp"; return 1; }
  done <<<"$files"
  rm -rf "$tmp"
  if git -C "$dir" diff --cached --quiet; then
    echo "$id ne change que la version du pom : la cible garde la sienne, rien à appliquer."
    return 1
  fi
  GIT_EDITOR=true git -C "$dir" cherry-pick --continue || return 1
  printf 'Version de pom résolue automatiquement :\n%b' "$notes"
}
`;

const PICK_FUNCTION = `pick() {
  local repo=$1 branch=$2 dir tmp= id before after side
  shift 2
  echo
  echo "=== $repo → $branch"
  if ! git -C "$ROOT/$repo" show-ref --verify --quiet "refs/heads/$branch"; then
    FAILED+=("$repo ($branch) : pas de branche locale de ce nom")
    return
  fi

  # Branche déjà ouverte quelque part : on y travaille seulement si rien n'est en cours.
  dir=$(git -C "$ROOT/$repo" worktree list --porcelain |
    awk -v ref="branch refs/heads/$branch" '/^worktree /{w=substr($0,10)} $0==ref{print w}')
  if [ -n "$dir" ]; then
    if [ -n "$(git -C "$dir" status --porcelain --untracked-files=no)" ] ||
      git -C "$dir" rev-parse -q --verify CHERRY_PICK_HEAD >/dev/null; then
      FAILED+=("$repo ($branch) : modifications ou cherry-pick en cours dans $dir")
      return
    fi
  else
    tmp=$(mktemp -d)
    if ! git -C "$ROOT/$repo" worktree add -q "$tmp/w" "$branch"; then
      FAILED+=("$repo ($branch) : impossible d'ouvrir la branche")
      rm -rf "$tmp"
      return
    fi
    dir=$tmp/w
  fi

  before=$(git -C "$dir" rev-parse --short HEAD)
  echo "Avant : $before"
  for id in "$@"; do
    side=target
    case $id in *:commit) side=commit id=\${id%:commit} ;; esac
    if git -C "$dir" cherry-pick -x "$id"; then
      continue
    fi
    if resolve_pom "$dir" "$id" "$side"; then
      continue
    fi
    git -C "$dir" cherry-pick --abort 2>/dev/null
    FAILED+=("$repo ($branch) : $id à faire à la main (conflit ou commit vide)")
  done

  after=$(git -C "$dir" rev-parse --short HEAD)
  if [ -n "$tmp" ]; then
    git -C "$ROOT/$repo" worktree remove --force "$dir"
    rm -rf "$tmp"
  fi

  if [ "$WITH_PUSH" = 1 ] && [ "$before" != "$after" ]; then
    push "$repo" "$branch"
  fi
}
`;

const SCRIPT_FOOTER = `
echo
if [ \${#FAILED[@]} -eq 0 ]; then
  echo "Terminé sans problème."
else
  echo "Terminé, avec des points à reprendre :"
  printf ' - %s\\n' "\${FAILED[@]}"
  exit 1
fi
`;

/** Le suffixe `:commit` demande au script de prendre la version de pom du commit. */
export const scriptId = (c: PickCommit) => (c.takeVersion ? `${c.id}:commit` : c.id);

export function buildScript(targets: PickTarget[], withPush: boolean): string {
  const calls = targets.map((t) =>
    [
      ...t.commits.map((c) => `# ${c.id} ${c.subject.replace(/[\r\n]+/g, ' ')}`),
      `pick ${quote(t.dir)} ${quote(t.branch)} ${t.commits.map((c) => quote(scriptId(c))).join(' ')}`,
    ].join('\n'),
  );
  const parts = [SCRIPT_HEADER, `WITH_PUSH=${withPush ? 1 : 0}\n`, PUSH_FUNCTION, POM_FUNCTIONS, PICK_FUNCTION];
  return `${parts.join('\n')}\n${calls.join('\n\n')}\n${SCRIPT_FOOTER}`;
}

/** Script de push seul, pour les branches avancées depuis le navigateur. */
export function buildPushScript(branches: { dir: string; branch: string }[]): string {
  const calls = branches.map((b) => `push ${quote(b.dir)} ${quote(b.branch)}`);
  return `${[SCRIPT_HEADER, PUSH_FUNCTION].join('\n')}\n${calls.join('\n')}\n${SCRIPT_FOOTER}`;
}
