# release-orchestrator

Angular 22 + Tailwind CSS 4, sans back. Vérifie les cherry-picks entre les branches TNR, Patch et Dev :

- tout commit TNR doit se retrouver sur Patch et Dev ;
- tout commit Patch doit se retrouver sur Dev ;
- tout commit d'une autre branche doit aller sur sa branche racine (TNR, Patch ou Dev), puis suivre la règle ci-dessus.

En mode manuel, un cherry-pick est reconnu par l'identité du message de commit (le graph ne contient pas les diffs).

En mode dossier, l'**analyse approfondie** (activée par défaut) compare le contenu des fichiers : un commit est reporté
si la cible contient déjà ses modifications ou un commit au diff identique. Sont signalés : même message mais contenu
différent (à vérifier, non coché), report partiel, revert et conflit possible.

## Deux modes

- **Manuel** : coller la sortie de `git log --graph --oneline --all --decorate`.
- **Dossier de projets** : choisir un dossier ; chaque projet git trouvé (jusqu'à 5 niveaux) est lu directement dans
  le navigateur et analysé. Rien n'est envoyé, et aucun `git fetch` n'est fait. Chrome et Edge lisent les
  fichiers à la demande ; Firefox et Safari listent tout le dossier, ce qui est plus lent. Les worktrees et
  sous-modules (`.git` sous forme de fichier) ne sont pas lus.

## Rafraîchir (Chrome, Edge)

**↻ Rafraîchir** relit le dossier ouvert (après un `git pull` par exemple) en gardant les réglages. Après un
rechargement de la page, **↻ Rouvrir** reprend le dernier dossier. Aucun `git fetch` n'est fait.

## Versions attendues (projet des tags)

En mode dossier, un second projet git peut contenir les versions attendues : un fichier par projet (nommé comme le
dossier du projet, avec ou sans extension, dans n'importe quel sous-dossier) avec des lignes `VERSION_2027-01=2027.01.01`.
Pour chaque projet et chaque branche (Dev, Patch, TNR), choisissez la version cible : le **dernier tag de la branche**
est comparé au tag attendu (`v1.2.0`, `1.2.0` et `nom-du-projet-1.2.0` sont équivalents : le nom du projet en début de tag est retiré) et les projets pas à jour sont mis en évidence, dans
la synthèse, le tableau des versions et le rapport. L'application ne fait ni `fetch` ni `pull` : elle affiche la date du
dernier fetch du projet des tags et les commandes à lancer. Quand le fichier d'un projet porte un autre nom, saisissez ce nom
sous le projet (liste de suggestions) : il est mémorisé et modifiable ; vide, le nom du projet est utilisé. Ce nom est aussi
retiré du début des tags.

À l'ouverture du projet des tags, l'application vérifie qu'il est sur la branche `dev` et à jour avec `origin/dev` (d'après le
dernier fetch) et le signale sinon. La commande proposée (bash ou PowerShell) fait `fetch`, `checkout dev` puis `pull --ff-only`.

Les branches choisies (Dev, Patch, TNR, et la branche racine des branches de travail) sont mémorisées par projet ; une
branche disparue est remplacée par la proposition automatique.

## Appliquer les cherry-picks manquants (mode dossier)

Les cases de la synthèse choisissent les projets pris en compte (choix mémorisé). Les commits se cochent un par un, par
branche (« Tout » / « Aucun ») ou en bloc.

Après sélection et validation, au choix :

- **Script** `cherry-pick.sh`, à lancer depuis le dossier des projets. Il utilise votre git, travaille dans un worktree
  temporaire si la branche n'est pas ouverte, et liste les conflits.
- **Depuis le navigateur** (Chrome, Edge) : crée les commits dans `.git` et avance la branche, sans toucher aux fichiers
  de travail. La branche cible ne doit pas être ouverte ; hooks et signature ne sont pas appliqués.

Les scripts existent en **bash** (`.sh`) et en **PowerShell** (`.ps1`, Windows) ; PowerShell est présélectionné sous
Windows. Ils peuvent être téléchargés, ou affichés et copiés dans l'application. Sous Windows :
`powershell -ExecutionPolicy Bypass -File chemin\vers\cherry-pick.ps1`.

### Conflits de version des pom.xml

Quand la branche cible a sa propre `<version>` de projet ou de `<parent>`, elle la garde et le reste du commit est
appliqué ; chaque résolution est listée. Un commit qui ne change que ces versions reste signalé (à vérifier, non coché).
Pour chaque commit concerné, la sélection propose de garder la version de la cible (par défaut) ou de prendre celle du
commit (analyse approfondie requise). Versions de dépendances, plugins et propriétés restent à résoudre à la main.
Cette règle vaut pour l'application depuis le navigateur, les scripts bash et PowerShell, et l'analyse.
La version PowerShell n'a jamais été exécutée.

### Push

Le navigateur ne peut pas pousser sans serveur (CORS, SSH). Le push passe donc par votre git : proposé à la fin de
`cherry-pick.sh`, ou via `push.sh` (à valider dans l'application) après une application depuis le navigateur. Dans les
deux cas le script liste les commits et demande confirmation branche par branche. Jamais de push forcé.

En PowerShell, la version affichée dans l'application se colle directement dans le terminal, depuis le dossier des
projets, sans fichier à télécharger.

## Mots-clés à ignorer

Les mots-clés saisis sont mémorisés dans le navigateur. Ceux déjà utilisés sont proposés sous le champ : un clic les
active ou les retire, `×` les oublie.

## Lancer

Nécessite Node >= 22.22.3 ou >= 24.15.

```bash
npm install
npm start
```
