import type { PickTarget } from './cherry-plan';

/**
 * Version PowerShell des scripts (Windows PowerShell 5.1 et PowerShell 7).
 * Même comportement que la version bash.
 */

/** Protège une valeur : PowerShell traite aussi les apostrophes typographiques comme des guillemets simples. */
const quote = (s: string) => `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`;

const HEADER = String.raw`# Généré par Release Orchestrator. À lancer depuis le dossier des projets.
$Root = (Get-Location).ProviderPath
$Failed = New-Object System.Collections.Generic.List[string]
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
`;

const PUSH_FUNCTION = String.raw`function Invoke-Push([string]$Repo, [string]$Branch) {
  $path = Join-Path $Root $Repo
  Write-Host ""
  Write-Host "=== Push $Repo : $Branch"
  $remote = git -C $path config "branch.$Branch.remote"
  if (-not $remote) { $remote = 'origin' }
  $target = git -C $path config "branch.$Branch.merge"
  if (-not $target) { $target = "refs/heads/$Branch" }
  if (@(git -C $path remote) -cnotcontains $remote) {
    $Failed.Add("$Repo ($Branch) : aucun dépôt distant, pas de push")
    return
  }

  # On relit le distant pour montrer exactement ce qui partirait.
  git -C $path fetch -q $remote $target
  if ($LASTEXITCODE -eq 0) {
    git -C $path merge-base --is-ancestor FETCH_HEAD "refs/heads/$Branch"
    if ($LASTEXITCODE -ne 0) {
      $Failed.Add("$Repo ($Branch) : en retard sur $remote, mettez la branche à jour avant de pousser")
      return
    }
    $range = @("FETCH_HEAD..refs/heads/$Branch")
  } else {
    $null = git -C $path ls-remote --exit-code $remote $target
    if ($LASTEXITCODE -ne 2) {
      $Failed.Add("$Repo ($Branch) : $remote injoignable, pas de push")
      return
    }
    Write-Host "La branche n'existe pas encore sur $remote : elle sera créée."
    $range = @("refs/heads/$Branch", '--not', "--remotes=$remote")
  }

  Write-Host "Commits qui seront poussés vers $remote ($($target -replace '^refs/heads/', '')) :"
  git -C $path --no-pager log --reverse '--format=  %h %an : %s' @range
  $answer = Read-Host "Pousser ? [o/N]"
  if ($answer -eq 'o' -or $answer -eq 'oui') {
    git -C $path push $remote "refs/heads/$($Branch):$target"
    if ($LASTEXITCODE -ne 0) { $Failed.Add("$Repo ($Branch) : push refusé") }
  } else {
    $Failed.Add("$Repo ($Branch) : non poussé (pas de confirmation)")
  }
}
`;

const PICK_FUNCTION = String.raw`function Invoke-Pick([string]$Repo, [string]$Branch, [string[]]$Commits) {
  $path = Join-Path $Root $Repo
  Write-Host ""
  Write-Host "=== $Repo → $Branch"
  git -C $path show-ref --verify --quiet "refs/heads/$Branch"
  if ($LASTEXITCODE -ne 0) {
    $Failed.Add("$Repo ($Branch) : pas de branche locale de ce nom")
    return
  }

  # Branche déjà ouverte quelque part : on y travaille seulement si rien n'est en cours.
  $dir = $null
  $worktree = $null
  foreach ($line in @(git -C $path worktree list --porcelain)) {
    if ($line.StartsWith('worktree ')) { $worktree = $line.Substring(9) }
    elseif ($line -ceq "branch refs/heads/$Branch") { $dir = $worktree }
  }
  $tmp = $null
  if ($dir) {
    $changes = git -C $dir status --porcelain --untracked-files=no
    $null = git -C $dir rev-parse -q --verify CHERRY_PICK_HEAD
    if ($changes -or $LASTEXITCODE -eq 0) {
      $Failed.Add("$Repo ($Branch) : modifications ou cherry-pick en cours dans $dir")
      return
    }
  } else {
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('ro-' + [guid]::NewGuid().ToString('N'))
    $dir = Join-Path $tmp 'w'
    git -C $path worktree add -q $dir $Branch
    if ($LASTEXITCODE -ne 0) {
      $Failed.Add("$Repo ($Branch) : impossible d'ouvrir la branche")
      return
    }
  }

  $before = git -C $dir rev-parse --short HEAD
  Write-Host "Avant : $before"
  foreach ($id in $Commits) {
    git -C $dir cherry-pick -x $id
    if ($LASTEXITCODE -ne 0) {
      $null = git -C $dir rev-parse -q --verify CHERRY_PICK_HEAD
      if ($LASTEXITCODE -eq 0) { git -C $dir cherry-pick --abort }
      $Failed.Add("$Repo ($Branch) : $id à faire à la main (conflit ou commit vide)")
    }
  }
  $after = git -C $dir rev-parse --short HEAD

  if ($tmp) {
    git -C $path worktree remove --force $dir
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
  if ($WithPush -and $before -ne $after) { Invoke-Push $Repo $Branch }
}
`;

const FOOTER = String.raw`
Write-Host ""
if ($Failed.Count -eq 0) {
  Write-Host "Terminé sans problème."
} else {
  Write-Host "Terminé, avec des points à reprendre :"
  foreach ($item in $Failed) { Write-Host " - $item" }
  exit 1
}
`;

/**
 * Version à coller dans un terminal PowerShell, sans fichier. Le bloc `& { }` est lu en entier avant de
 * s'exécuter (les confirmations ne consomment pas la suite du collage), et `exit` est retiré car il
 * fermerait la fenêtre.
 */
export const toPasteable = (script: string) => `& {\n${script.replace(/^ *exit 1\n/m, '').trimEnd()}\n}\n`;

export function buildPowerShellScript(targets: PickTarget[], withPush: boolean): string {
  const calls = targets.map((t) =>
    [
      ...t.commits.map((c) => `# ${c.id} ${c.subject.replace(/[\r\n]+/g, ' ')}`),
      `Invoke-Pick ${quote(t.dir)} ${quote(t.branch)} @(${t.commits.map((c) => quote(c.id)).join(', ')})`,
    ].join('\n'),
  );
  const parts = [HEADER, `$WithPush = $${withPush}\n`, PUSH_FUNCTION, PICK_FUNCTION];
  return `${parts.join('\n')}\n${calls.join('\n\n')}\n${FOOTER}`;
}

export function buildPowerShellPushScript(branches: { dir: string; branch: string }[]): string {
  const calls = branches.map((b) => `Invoke-Push ${quote(b.dir)} ${quote(b.branch)}`);
  return `${[HEADER, PUSH_FUNCTION].join('\n')}\n${calls.join('\n')}\n${FOOTER}`;
}
