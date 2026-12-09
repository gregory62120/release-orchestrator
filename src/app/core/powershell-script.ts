import { scriptId, type PickTarget } from './cherry-plan';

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

/**
 * Même règle que `pom.ts` : quand seuls des `pom.xml` sont en conflit et que la cible a sa propre version
 * du projet ou du parent, elle la garde. Les fichiers sont lus et écrits en latin1, octet pour octet.
 */
const POM_FUNCTIONS = String.raw`# Position du texte de l'élément désigné par son chemin depuis la racine d'un pom.
function Find-PomElement([string]$Xml, [string]$Want) {
  $pattern = '<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(/?)([\w.:-]+)(?:\s[^<>]*?)?(/?)>'
  $stack = New-Object System.Collections.Generic.List[string]
  $start = -1
  foreach ($token in [regex]::Matches($Xml, $pattern)) {
    if (-not $token.Groups[2].Success -or $token.Groups[3].Value -eq '/') { continue }
    if ($token.Groups[1].Value -eq '/') {
      if ($start -ge 0 -and ($stack -join '/') -ceq $Want) { return @{ Start = $start; End = $token.Index } }
      if ($stack.Count -gt 0) { $stack.RemoveAt($stack.Count - 1) }
    } else {
      $stack.Add($token.Groups[2].Value)
      if (($stack -join '/') -ceq $Want) { $start = $token.Index + $token.Length }
    }
  }
  return $null
}

# Résout le cherry-pick en cours. Renvoie $false, sans rien valider, si un conflit ne relève pas des versions.
function Resolve-Pom([string]$Dir, [string]$Id, [string]$Side) {
  $files = @(git -C $Dir -c core.quotepath=off diff --name-only --diff-filter=U)
  if ($files.Count -eq 0) { return $false }
  if (@($files | Where-Object { $_ -cnotmatch '(^|/)pom\.xml$' }).Count -gt 0) { return $false }
  $latin1 = [System.Text.Encoding]::GetEncoding(28591)
  $notes = New-Object System.Collections.Generic.List[string]
  $temporary = New-Object System.Collections.Generic.List[string]
  try {
    foreach ($file in $files) {
      # git écrit lui-même les trois versions (base, cible, commit) : aucun réencodage par PowerShell.
      $line = [string](git -C $Dir checkout-index --stage=all -- $file)
      $names = @(($line -split [char]9)[0] -split ' ')
      if ($names.Count -ne 3 -or $names -contains '.') { return $false }
      $paths = @($names | ForEach-Object { Join-Path $Dir $_ })
      foreach ($p in $paths) { $temporary.Add($p) }
      $base = [System.IO.File]::ReadAllText($paths[0], $latin1)
      $ours = [System.IO.File]::ReadAllText($paths[1], $latin1)
      $theirs = [System.IO.File]::ReadAllText($paths[2], $latin1)
      foreach ($slot in @('project/parent/version', 'project/version')) {
        $b = Find-PomElement $base $slot
        $o = Find-PomElement $ours $slot
        $t = Find-PomElement $theirs $slot
        if (-not $b -or -not $o -or -not $t) { continue }
        $bv = $base.Substring($b.Start, $b.End - $b.Start)
        $ov = $ours.Substring($o.Start, $o.End - $o.Start)
        $tv = $theirs.Substring($t.Start, $t.End - $t.Start)
        if ($bv -ceq $ov) { continue }
        if ($Side -eq 'commit' -and $tv -cne $bv) {
          $base = $base.Substring(0, $b.Start) + $tv + $base.Substring($b.End)
          $ours = $ours.Substring(0, $o.Start) + $tv + $ours.Substring($o.End)
          if ($tv -cne $ov) { $notes.Add("  $Id $file ($slot) : $tv prise du commit, la cible avait $ov") }
          continue
        }
        $base = $base.Substring(0, $b.Start) + $ov + $base.Substring($b.End)
        $theirs = $theirs.Substring(0, $t.Start) + $ov + $theirs.Substring($t.End)
        if ($tv -cne $ov -and $tv -cne $bv) { $notes.Add("  $Id $file ($slot) : $ov conservée, le commit avait $tv") }
      }
      [System.IO.File]::WriteAllText($paths[0], $base, $latin1)
      [System.IO.File]::WriteAllText($paths[1], $ours, $latin1)
      [System.IO.File]::WriteAllText($paths[2], $theirs, $latin1)
      git -C $Dir merge-file -q $names[1] $names[0] $names[2]
      if ($LASTEXITCODE -ne 0) { return $false }
      Copy-Item -LiteralPath $paths[1] -Destination (Join-Path $Dir $file) -Force -ErrorAction Stop
      git -C $Dir add -- $file
      if ($LASTEXITCODE -ne 0) { return $false }
    }
    git -C $Dir diff --cached --quiet
    if ($LASTEXITCODE -eq 0) {
      Write-Host "$Id ne change que la version du pom : la cible garde la sienne, rien à appliquer."
      return $false
    }
    $editor = $env:GIT_EDITOR
    $env:GIT_EDITOR = 'true'
    git -C $Dir cherry-pick --continue | Out-Host
    $code = $LASTEXITCODE
    $env:GIT_EDITOR = $editor
    if ($code -ne 0) { return $false }
  } catch {
    Write-Host "Résolution du pom impossible : $_"
    return $false
  } finally {
    foreach ($p in $temporary) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
  }
  Write-Host "Version de pom résolue automatiquement :"
  foreach ($note in $notes) { Write-Host $note }
  return $true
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
  foreach ($item in $Commits) {
    $id = $item -replace ':commit$', ''
    $side = if ($item -cne $id) { 'commit' } else { 'target' }
    git -C $dir cherry-pick -x $id
    if ($LASTEXITCODE -ne 0 -and -not (Resolve-Pom $dir $id $side)) {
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
      `Invoke-Pick ${quote(t.dir)} ${quote(t.branch)} @(${t.commits.map((c) => quote(scriptId(c))).join(', ')})`,
    ].join('\n'),
  );
  const parts = [HEADER, `$WithPush = $${withPush}\n`, PUSH_FUNCTION, POM_FUNCTIONS, PICK_FUNCTION];
  return `${parts.join('\n')}\n${calls.join('\n\n')}\n${FOOTER}`;
}

export function buildPowerShellPushScript(branches: { dir: string; branch: string }[]): string {
  const calls = branches.map((b) => `Invoke-Push ${quote(b.dir)} ${quote(b.branch)}`);
  return `${[HEADER, PUSH_FUNCTION].join('\n')}\n${calls.join('\n')}\n${FOOTER}`;
}
