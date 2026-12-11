import { Component, computed, effect, ElementRef, signal, untracked, viewChild } from '@angular/core';
import { analyze, suggestBranches, verdictKey } from './core/analysis';
import type { Verdict } from './core/verdict';
import { pickTargets, type PickTarget } from './core/cherry-plan';
import type { Committer, PickResult } from './core/git-writer';
import { exportReport, type ExportFormat } from './core/export-report';
import { findRepositories, fromFileList, fromHandle, type DirEntry } from './core/folder-source';
import { parseGitGraph } from './core/graph-parser';
import { loadLastFolder, saveLastFolder } from './core/last-folder';
import type { BranchState } from './core/git-loader';
import { checkTag, lastFetch, projectName, readTagFiles, optionId, type TagFile, type TagRow } from './core/tag-versions';
import { ROLES, ROLE_LABEL, type ParsedGraph, type Role, type RoleBranches } from './core/models';
import { ROLE_CHIP } from './core/role-style';
import { CherryPickPanel } from './ui/cherry-pick-panel';
import { CommitMatrix } from './ui/commit-matrix';
import { KeywordFilter, splitKeywords } from './ui/keyword-filter';
import { TagPanel, TagReport } from './ui/tag-panel';
import { ScriptViewer } from './ui/script-viewer';
import { ProjectsOverview, type ProjectSummary } from './ui/projects-overview';
import { ReleasesTable } from './ui/releases-table';
import { SourceReportView } from './ui/source-report';
import { TodoPanel } from './ui/todo-panel';
import { VersionMatrix } from './ui/version-matrix';
import { VersionsPanel } from './ui/versions-panel';

const PLACEHOLDER = `*   1824a97 (HEAD -> develop) Merge feature/x
|\\
| * bcb941c (feature/hotfix-pdf) fix: pdf marges
| * d8696ff (patch/1.0) fix: crash au demarrage
...`;

const STORAGE_KEY = 'release-orchestrator.ignored-commits';

const KEYWORDS_KEY = 'release-orchestrator.keywords';

function loadKeywords(): string {
  try {
    return localStorage.getItem(KEYWORDS_KEY) ?? '';
  } catch {
    return '';
  }
}

const BRANCHES_KEY = 'release-orchestrator.branch-choices.v2';
const TAG_ALIASES_KEY = 'release-orchestrator.tag-aliases';

interface SavedSettings {
  selection?: RoleBranches;
  overrides?: Record<string, Role>;
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '') ?? fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // stockage indisponible : le choix ne vaut que pour cette session
  }
}

const TAG_CHOICES_KEY = 'release-orchestrator.tag-choices';

function loadTagChoices(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(TAG_CHOICES_KEY) ?? '{}');
  } catch {
    return {};
  }
}

const EXCLUDED_KEY = 'release-orchestrator.excluded-projects';

/** Projets écartés, mémorisés sous la forme `dossier/projet`. */
function loadExcluded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(EXCLUDED_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}

function loadIgnored(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]'));
  } catch {
    return new Set();
  }
}

/** Un graph chargé et les réglages qui lui sont propres. */
interface Workspace {
  graph: ParsedGraph;
  selection: RoleBranches;
  overrides: Record<string, Role>;
}

interface Project {
  path: string;
  dir: string;
  gitDir?: DirEntry;
  workspace?: Workspace;
  error?: string;
}

type Mode = 'manual' | 'folder';

/** Branches proposées, puis celles déjà choisies pour ce projet quand elles existent encore. */
function toWorkspace(graph: ParsedGraph, saved?: SavedSettings): Workspace {
  const s = suggestBranches(graph);
  const exists = (name: string) => graph.branches.some((b) => b.name === name);
  const suggested: RoleBranches = { tnr: s.tnr ?? '', patch: s.patch ?? '', dev: s.dev ?? '' };
  const selection = { ...suggested };
  for (const role of ROLES) {
    const choice = saved?.selection?.[role];
    // Un choix « aucune » est conservé ; une branche disparue est remplacée par la proposition.
    if (choice === '' && role !== 'dev') selection[role] = '';
    else if (choice && exists(choice)) selection[role] = choice;
  }
  const overrides = Object.fromEntries(
    Object.entries(saved?.overrides ?? {}).filter(([branch, role]) => exists(branch) && ROLES.includes(role)),
  );
  return { graph, selection, overrides };
}

function mergeResults(before: PickResult[], after: PickResult[]): PickResult[] {
  const all = new Map(before.map((r) => [`${r.path}|${r.branch}`, r]));
  for (const r of after) {
    const old = all.get(`${r.path}|${r.branch}`);
    // `previous` garde le tout premier point de départ, pour annuler l'ensemble.
    all.set(`${r.path}|${r.branch}`, { ...r, resolved: [...(old?.resolved ?? []), ...r.resolved], applied: r.applied + (old?.applied ?? 0), previous: old?.previous ?? r.previous });
  }
  return [...all.values()];
}

const NO_SELECTION: RoleBranches = { tnr: '', patch: '', dev: '' };

@Component({
  selector: 'app-root',
  imports: [VersionsPanel, ReleasesTable, TodoPanel, SourceReportView, CommitMatrix, VersionMatrix, ProjectsOverview, CherryPickPanel, KeywordFilter, TagPanel, TagReport, ScriptViewer],
  templateUrl: './app.html',
})
export class App {
  protected readonly roles = ROLES;
  protected readonly label = ROLE_LABEL;
  protected readonly chip = ROLE_CHIP;
  protected readonly placeholder = PLACEHOLDER;

  protected readonly raw = signal('');
  protected readonly mode = signal<Mode>('manual');
  protected readonly modes: { id: Mode; label: string }[] = [
    { id: 'manual', label: 'Manuel (coller un git graph)' },
    { id: 'folder', label: 'Dossier de projets' },
  ];
  private readonly manual = signal<Workspace | undefined>(undefined);
  protected readonly projects = signal<Project[]>([]);
  protected readonly activePath = signal<string | undefined>(undefined);
  protected readonly folderName = signal('');
  /** Message d'avancement pendant la lecture du dossier. */
  protected readonly loading = signal('');
  protected readonly folderError = signal('');
  /** Chrome et Edge lisent le dossier à la demande ; les autres passent par un champ de fichiers. */
  protected readonly canPickDirectory = 'showDirectoryPicker' in window;

  /** Dossier choisi via Chrome / Edge : seul cas où l'on peut écrire. */
  protected readonly rootHandle = signal<FileSystemDirectoryHandle | undefined>(undefined);
  protected readonly applying = signal(false);
  protected readonly pickResults = signal<PickResult[]>([]);

  /** Comparaison du contenu des fichiers (mode dossier uniquement). */
  protected readonly deep = signal(true);
  /** Résultats par projet puis par `verdictKey` ; `null` : comparaison impossible. */
  private readonly verdicts = signal<Record<string, Map<string, Verdict | null>>>({});
  protected readonly comparing = signal('');
  private comparingNow = false;

  private verdictsOf(path: string | undefined): Map<string, Verdict> | undefined {
    if (!this.deep() || this.mode() !== 'folder' || !path) return undefined;
    const known = this.verdicts()[path];
    return known && new Map([...known].filter((e): e is [string, Verdict] => !!e[1]));
  }

  /** Couples (commit, tête de cible) restant à comparer. */
  private readonly jobs = computed(() => {
    if (!this.deep() || this.loading()) return [];
    return this.projects().flatMap(({ path, gitDir, workspace }) => {
      // Un projet écarté n'est comparé que si son rapport est affiché.
      if (!gitDir || !workspace || (this.isExcluded(path) && path !== this.activePath())) return [];
      const { graph, selection, overrides } = workspace;
      const analysis = analyze(graph, selection, overrides, this.keywords(), this.ignoredIds());
      const known = this.verdicts()[path];
      const jobs = new Map<string, { path: string; gitDir: DirEntry; graph: ParsedGraph; key: string; id: string; tip: string; match?: string }>();
      for (const check of analysis?.sources.flatMap((s) => s.checks) ?? []) {
        for (const t of check.targets) {
          const key = verdictKey(check.commit.id, t.tip);
          if (t.byAncestry || known?.has(key)) continue;
          // Sans résultat connu, `matchId` est le commit de même message.
          jobs.set(key, { path, gitDir, graph, key, id: check.commit.id, tip: t.tip, match: t.matchId });
        }
      }
      return [...jobs.values()];
    });
  });

  // --- Projet des tags : versions attendues par projet et par branche ---
  protected readonly tagDir = signal<DirEntry | undefined>(undefined);
  protected readonly tagHandle = signal<FileSystemDirectoryHandle | undefined>(undefined);
  protected readonly lastTagFolder = signal<FileSystemDirectoryHandle | undefined>(undefined);
  protected readonly tagName = signal('');
  protected readonly tagFiles = signal<TagFile[]>([]);
  protected readonly tagFetched = signal<number | undefined>(undefined);
  protected readonly tagBranch = signal<BranchState | undefined>(undefined);
  /** Ce qui empêche de considérer le projet des tags comme à jour sur dev. */
  protected readonly tagBranchIssues = computed(() => {
    const b = this.tagBranch();
    if (!b) return [];
    const issues: string[] = [];
    if (!b.hasLocal) issues.push('la branche dev n\'existe pas en local');
    if (b.current !== 'dev') issues.push(`le projet est sur « ${b.current ?? 'HEAD détachée'} », pas sur dev`);
    if (b.behind) issues.push('dev est en retard sur origin/dev (pull à faire)');
    return issues;
  });
  protected readonly tagLoading = signal('');
  protected readonly tagError = signal('');
  private readonly tagChoices = signal(loadTagChoices());
  /** Nom de fichier saisi à la main, par projet, quand il diffère du nom du projet. */
  private readonly tagAliases = signal<Record<string, string>>(loadJson(TAG_ALIASES_KEY, {}));
  protected readonly tagAvailable = signal<string[]>([]);
  private tagToken = 0;

  /** Noms de projets, sous forme de texte pour ne relancer la lecture que s'ils changent. */
  private readonly projectNames = computed(() => {
    const aliases = this.tagAliases();
    const names = this.projects()
      .filter((p) => !p.error)
      .map((p) => (aliases[this.tagKeyOf(p.path)] ?? projectName(p.path)).toLowerCase());
    return [...new Set(names)].sort().join('\n');
  });

  private tagKeyOf(path: string) {
    return `${this.folderName()}/${path}`;
  }

  protected chooseAlias({ path, value }: { path: string; value: string }) {
    const next = { ...this.tagAliases() };
    const name = value.trim();
    if (name) next[this.tagKeyOf(path)] = name;
    else delete next[this.tagKeyOf(path)];
    this.tagAliases.set(next);
    saveJson(TAG_ALIASES_KEY, next);
  }

  protected readonly tagRows = computed<TagRow[]>(() => {
    if (!this.tagDir()) return [];
    const files = this.tagFiles();
    const choices = this.tagChoices();
    const summaries = this.summaries();
    return this.projects().flatMap(({ path, workspace }, i) => {
      const summary = summaries[i];
      if (!workspace || summary.excluded || summary.error) return [];
      const alias = this.tagAliases()[this.tagKeyOf(path)];
      const lookup = (alias ?? projectName(path)).toLowerCase();
      const matching = files.filter((f) => f.name === lookup);
      const options = matching.flatMap((f) => f.entries);
      const analysis = summary.analysis;
      const roles = (['dev', 'patch', 'tnr'] as Role[])
        .filter((role) => analysis?.roles.includes(role))
        .map((role) => {
          const selected = options.find((o) => optionId(o) === choices[this.tagKey(path, role)]);
          const info = analysis!.versions.find((v) => v.role === role);
          return {
            role,
            branch: workspace.selection[role],
            selected,
            status: selected && info ? checkTag(workspace.graph, info, selected.tag, [projectName(path), alias ?? '']) : undefined,
          };
        });
      return [{ path, alias, lookup, files: matching, options, roles }];
    });
  });

  protected readonly tagStats = computed(() => {
    if (!this.tagDir()) return undefined;
    return Object.fromEntries(
      this.tagRows().map((row) => {
        const chosen = row.roles.filter((r) => r.selected);
        return [row.path, { files: row.files.length, checked: chosen.length, issues: chosen.filter((r) => r.status && r.status.kind !== 'ok').length }];
      }),
    );
  });

  /** Au moins une version cible a été choisie. */
  protected readonly tagChosen = computed(() => Object.values(this.tagStats() ?? {}).some((s) => s.checked));

  protected tagChosenIn(row: TagRow) {
    return row.roles.some((r) => r.selected);
  }

  protected readonly outdatedCount = computed(() => Object.values(this.tagStats() ?? {}).filter((s) => s.issues).length);
  protected readonly activeTag = computed(() => this.tagRows().find((r) => r.path === this.activePath()));
  /** Un fetch de plus de 24 h (ou jamais fait) fausse la vérification. */
  protected readonly tagFetchOld = computed(() => {
    const at = this.tagFetched();
    return at === undefined || Date.now() - at > 24 * 3600 * 1000;
  });
  protected readonly tagFetchLabel = computed(() => {
    const at = this.tagFetched();
    return at === undefined ? 'Aucun fetch détecté' : `Dernier fetch : ${new Date(at).toLocaleString('fr-FR')}`;
  });
  protected readonly updateBash = computed(() => {
    const dir = `'${this.tagName().replace(/'/g, `'\\''`)}'`;
    return `git -C ${dir} fetch --all --prune --tags && git -C ${dir} checkout dev && git -C ${dir} pull --ff-only`;
  });
  protected readonly updatePowerShell = computed(() => {
    const dir = `'${this.tagName().replace(/['‘’]/g, '$&$&')}'`;
    return `git -C ${dir} fetch --all --prune --tags; if ($?) { git -C ${dir} checkout dev }; if ($?) { git -C ${dir} pull --ff-only }`;
  });

  private tagKey(path: string, role: Role) {
    return `${this.folderName()}/${path}|${role}`;
  }

  protected chooseTag({ path, role, value }: { path: string; role: Role; value: string }) {
    const next = { ...this.tagChoices() };
    if (value) next[this.tagKey(path, role)] = value;
    else delete next[this.tagKey(path, role)];
    this.tagChoices.set(next);
    try {
      localStorage.setItem(TAG_CHOICES_KEY, JSON.stringify(next));
    } catch {
      // stockage indisponible : le choix ne vaut que pour cette session
    }
  }

  private setTagRoot(root: DirEntry, name: string) {
    this.tagName.set(name);
    this.tagDir.set(root);
  }

  protected async pickTagFolder() {
    const picker = window as unknown as { showDirectoryPicker(): Promise<FileSystemDirectoryHandle> };
    try {
      const handle = await picker.showDirectoryPicker();
      this.tagHandle.set(handle);
      this.lastTagFolder.set(handle);
      void saveLastFolder(handle, 'tags');
      this.setTagRoot(fromHandle(handle), handle.name);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') this.tagError.set(`Lecture impossible : ${(e as Error).message}`);
    }
  }

  protected pickTagFiles(event: Event) {
    const input = event.target as HTMLInputElement;
    const root = fromFileList(input.files ?? []);
    input.value = '';
    if (root) {
      this.tagHandle.set(undefined);
      this.setTagRoot(root, root.name);
    }
  }

  /** Relit le projet des tags (après un `git pull`). */
  protected refreshTags() {
    const handle = this.tagHandle();
    if (handle) this.setTagRoot(fromHandle(handle), handle.name);
  }

  protected async reopenTags() {
    const last = this.lastTagFolder();
    if (!last) return;
    this.tagError.set('');
    try {
      const handle = last as unknown as { requestPermission(o: { mode: 'read' }): Promise<PermissionState> };
      if ((await handle.requestPermission({ mode: 'read' })) !== 'granted') {
        this.tagError.set('Autorisation de lecture refusée.');
        return;
      }
      this.tagHandle.set(last);
      this.setTagRoot(fromHandle(last), last.name);
    } catch (e) {
      this.tagError.set(`Lecture impossible : ${(e as Error).message}`);
    }
  }

  private async readTags(root: DirEntry, names: string) {
    const token = ++this.tagToken;
    this.tagLoading.set('Lecture du projet des tags…');
    this.tagError.set('');
    try {
      const { files, available } = await readTagFiles(root, new Set(names ? names.split('\n') : []));
      const fetched = await lastFetch(root);
      const gitDir = (await root.entries()).get('.git');
      const state = gitDir?.kind === 'dir' ? await (await import('./core/git-loader')).branchState(gitDir, 'dev').catch(() => undefined) : undefined;
      if (token !== this.tagToken) return;
      this.tagBranch.set(state);
      this.tagFiles.set(files);
      this.tagAvailable.set(available);
      this.tagFetched.set(fetched);
    } catch (e) {
      if (token === this.tagToken) this.tagError.set(`Lecture impossible : ${(e as Error).message}`);
    } finally {
      if (token === this.tagToken) this.tagLoading.set('');
    }
  }

  /** Dernier dossier ouvert, proposé au retour sur la page. */
  protected readonly lastFolder = signal<FileSystemDirectoryHandle | undefined>(undefined);

  /** Relit le même dossier en gardant les réglages (branches, projets, commits cochés). */
  protected async refresh() {
    const root = this.rootHandle();
    if (!root || this.loading() || this.applying()) return;
    await this.loadFolder(fromHandle(root), true);
  }

  protected async reopen() {
    const last = this.lastFolder();
    if (!last || this.loading()) return;
    this.folderError.set('');
    try {
      const handle = last as unknown as { requestPermission(o: { mode: 'read' }): Promise<PermissionState> };
      if ((await handle.requestPermission({ mode: 'read' })) !== 'granted') {
        this.folderError.set('Autorisation de lecture refusée.');
        return;
      }
      this.rootHandle.set(last);
      await this.loadFolder(fromHandle(last));
    } catch (e) {
      this.folderError.set(`Lecture impossible : ${(e as Error).message}`);
    }
  }

  constructor() {
    if (this.canPickDirectory) {
      void loadLastFolder().then((handle) => this.lastFolder.set(handle));
      void loadLastFolder('tags').then((handle) => this.lastTagFolder.set(handle));
    }
    effect(() => {
      const root = this.tagDir();
      const names = this.projectNames();
      if (root) untracked(() => this.readTags(root, names));
    });
    effect(() => {
      if (this.jobs().length) untracked(() => this.compare());
    });
  }

  private async compare() {
    if (this.comparingNow) return;
    this.comparingNow = true;
    try {
      const { contentChecker } = await import('./core/content-check');
      const checkers = new Map<DirEntry, ReturnType<typeof contentChecker>>();
      for (let jobs = this.jobs(); jobs.length; jobs = this.jobs()) {
        const { path, gitDir, graph, key, id, tip, match } = jobs[0];
        this.comparing.set(`Comparaison du contenu : ${path} (${jobs.length} restant(s))…`);
        let checker = checkers.get(gitDir);
        if (!checker) checkers.set(gitDir, (checker = contentChecker(gitDir, graph)));
        let verdict: Verdict | null = null;
        try {
          verdict = await checker(id, tip, match);
        } catch (e) {
          this.folderError.set(`${path} : contenu de ${id} illisible (${(e as Error).message}). Résultat basé sur le message.`);
        }
        this.verdicts.update((all) => ({ ...all, [path]: new Map(all[path]).set(key, verdict) }));
        // Laisse l'affichage se rafraîchir.
        await new Promise((resolve) => setTimeout(resolve));
      }
    } finally {
      this.comparing.set('');
      this.comparingNow = false;
    }
  }

  private readonly excludedProjects = signal(loadExcluded());

  private isExcluded(path: string) {
    return this.excludedProjects().has(`${this.folderName()}/${path}`);
  }

  protected includeProjects({ paths, included }: { paths: string[]; included: boolean }) {
    const next = new Set(this.excludedProjects());
    for (const path of paths) {
      const key = `${this.folderName()}/${path}`;
      if (included) next.delete(key);
      else next.add(key);
    }
    this.excludedProjects.set(next);
    try {
      localStorage.setItem(EXCLUDED_KEY, JSON.stringify([...next]));
    } catch {
      // stockage indisponible : le choix ne vaut que pour cette session
    }
  }

  private readonly current = computed(() =>
    this.mode() === 'manual'
      ? this.manual()
      : this.projects().find((p) => p.path === this.activePath())?.workspace,
  );
  protected readonly graph = computed(() => this.current()?.graph ?? null);
  protected readonly selection = computed(() => this.current()?.selection ?? NO_SELECTION);
  private readonly overrides = computed(() => this.current()?.overrides ?? {});
  protected readonly projectName = computed(() => (this.mode() === 'folder' ? this.activePath() : undefined));
  protected readonly onlyMissing = signal(true);
  private readonly report = viewChild<ElementRef<HTMLElement>>('report');
  protected readonly exporting = signal(false);
  protected readonly today = new Date().toLocaleDateString('fr-FR', { dateStyle: 'long' });
  protected readonly formats: { id: ExportFormat; label: string }[] = [
    { id: 'pdf', label: 'PDF' },
    { id: 'png', label: 'Image PNG' },
    { id: 'jpeg', label: 'Image JPEG' },
  ];
  protected readonly ignoreText = signal(loadKeywords());
  protected readonly ignoredIds = signal<Set<string>>(loadIgnored());
  protected readonly ignoredCommits = computed(() => {
    const g = this.graph();
    return g ? [...this.ignoredIds()].map((id) => g.byId.get(id)).filter((c) => !!c) : [];
  });
  protected readonly keywords = computed(() => splitKeywords(this.ignoreText()));

  private readonly chosen = computed(() => ROLES.map((r) => this.selection()[r]).filter(Boolean));

  protected readonly ready = computed(
    () => !!this.selection().dev && new Set(this.chosen()).size === this.chosen().length,
  );

  protected readonly duplicate = computed(() => new Set(this.chosen()).size !== this.chosen().length);

  protected readonly analysis = computed(() => {
    const g = this.graph();
    return g && this.ready()
      ? analyze(g, this.selection(), this.overrides(), this.keywords(), this.ignoredIds(), this.verdictsOf(this.activePath()))
      : undefined;
  });

  protected readonly summaries = computed<ProjectSummary[]>(() =>
    this.projects().map(({ path, workspace, error }) => {
      if (!workspace) return { path, error, warnings: 0 };
      const { graph, selection, overrides } = workspace;
      return {
        path,
        excluded: this.isExcluded(path),
        analysis: analyze(graph, selection, overrides, this.keywords(), this.ignoredIds(), this.verdictsOf(path)),
        branches: ROLES.slice()
          .reverse()
          .filter((r) => selection[r])
          .map((r) => `${ROLE_LABEL[r]} : ${selection[r]}`)
          .join(' · '),
        warnings: graph.warnings.length,
      };
    }),
  );

  protected readonly pickList = computed(() => {
    // Pas de proposition tant que la lecture est en cours.
    if (this.loading() || this.comparing() || this.jobs().length) return [];
    const summaries = this.summaries();
    return this.projects().flatMap(({ path, dir, workspace }, i) => {
      const analysis = summaries[i].analysis;
      return workspace && analysis && !summaries[i].excluded ? pickTargets(path, dir, workspace.graph, workspace.selection, analysis) : [];
    });
  });

  protected async applyPicks({ targets, committer }: { targets: PickTarget[]; committer: Committer }) {
    const root = this.rootHandle();
    if (!root || this.applying()) return;
    this.applying.set(true);
    this.folderError.set('');
    try {
      const handle = root as unknown as { requestPermission(o: { mode: 'readwrite' }): Promise<PermissionState> };
      if ((await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
        this.folderError.set("Autorisation d'écriture refusée : rien n'a été modifié.");
        return;
      }
      const { applyPicks } = await import('./core/git-writer');
      const results = await applyPicks(root, targets, committer);
      // Les branches avancées précédemment restent proposées au push.
      this.pickResults.update((before) => mergeResults(before, results));
      // Relecture pour vérifier le résultat, en gardant les réglages de chaque projet.
      await this.loadFolder(fromHandle(root), true);
    } catch (e) {
      this.folderError.set(`Application impossible : ${(e as Error).message}`);
    } finally {
      this.applying.set(false);
    }
  }

  protected setKeywords(text: string) {
    this.ignoreText.set(text);
    try {
      localStorage.setItem(KEYWORDS_KEY, text);
    } catch {
      // stockage indisponible : les mots-clés ne valent que pour cette session
    }
  }

  protected parse() {
    this.manual.set(toWorkspace(parseGitGraph(this.raw())));
  }

  protected async pickDirectory() {
    const picker = window as unknown as { showDirectoryPicker(): Promise<FileSystemDirectoryHandle> };
    try {
      const handle = await picker.showDirectoryPicker();
      this.rootHandle.set(handle);
      this.lastFolder.set(handle);
      void saveLastFolder(handle);
      await this.loadFolder(fromHandle(handle));
    } catch (e) {
      // Fermeture de la fenêtre de choix : rien à signaler.
      if ((e as Error).name !== 'AbortError') this.folderError.set(`Lecture impossible : ${(e as Error).message}`);
    }
  }

  protected async pickFiles(event: Event) {
    const input = event.target as HTMLInputElement;
    const root = fromFileList(input.files ?? []);
    input.value = '';
    if (root) await this.loadFolder(root);
  }

  private async loadFolder(root: DirEntry, reload = false) {
    const previous = new Map(reload ? this.projects().map((p) => [p.path, p.workspace]) : []);
    const active = reload ? this.activePath() : undefined;
    if (!reload) {
      this.pickResults.set([]);
      this.verdicts.set({});
    }
    this.folderError.set('');
    this.projects.set([]);
    this.activePath.set(undefined);
    this.folderName.set(root.name);
    this.loading.set('Recherche des projets git…');
    try {
      const repositories = await findRepositories(root);
      if (!repositories.length) this.folderError.set('Aucun projet git trouvé dans ce dossier.');

      // Chargé à la demande : le mode manuel n'a pas besoin de la lecture des dépôts.
      const { loadGraph } = await import('./core/git-loader');
      for (const [i, { path, dir, gitDir }] of repositories.entries()) {
        this.loading.set(`Lecture de ${path} (${i + 1}/${repositories.length})…`);
        let project: Project;
        try {
          if (gitDir) {
            const graph = await loadGraph(gitDir);
            const kept = previous.get(path);
            // Les branches choisies sont gardées, sauf si l'une d'elles n'existe plus.
            const valid = kept && ROLES.every((r) => !kept.selection[r] || graph.branches.some((b) => b.name === kept.selection[r]));
            const workspace = kept && valid ? { ...kept, graph } : toWorkspace(graph, this.branchChoices()[this.settingsKey(path)]);
            project = { path, dir, gitDir, workspace };
          } else {
            project = { path, dir, error: 'Worktree ou sous-module : dépôt situé ailleurs, non lisible' };
          }
        } catch (e) {
          project = { path, dir, error: `Dépôt illisible : ${(e as Error).message}` };
        }
        this.projects.update((all) => [...all, project]);
      }
      const kept = this.projects().some((p) => p.path === active && p.workspace);
      this.activePath.set(kept ? active : this.projects().find((p) => p.workspace)?.path);
    } catch (e) {
      this.folderError.set(`Lecture impossible : ${(e as Error).message}`);
    } finally {
      this.loading.set('');
    }
  }

  private updateWorkspace(change: (w: Workspace) => Workspace) {
    if (this.mode() === 'manual') {
      this.manual.update((w) => w && change(w));
    } else {
      const active = this.projects().find((p) => p.path === this.activePath() && p.workspace);
      if (!active?.workspace) return;
      const next = change(active.workspace);
      this.projects.update((all) => all.map((p) => (p === active ? { ...p, workspace: next } : p)));
      // Les branches choisies sont mémorisées pour ce projet.
      this.branchChoices.update((all) => ({ ...all, [this.settingsKey(active.path)]: this.remember(this.settingsKey(active.path), active.workspace!, next) }));
      saveJson(BRANCHES_KEY, this.branchChoices());
    }
  }

  /** Ne mémorise que ce que l'utilisateur vient de changer : une proposition automatique ne doit pas devenir un choix figé. */
  private remember(key: string, before: Workspace, after: Workspace): SavedSettings {
    const saved = this.branchChoices()[key] ?? {};
    const selection: Partial<RoleBranches> = { ...saved.selection };
    for (const role of ROLES) if (after.selection[role] !== before.selection[role]) selection[role] = after.selection[role];
    return { selection: selection as RoleBranches, overrides: after.overrides };
  }

  private readonly branchChoices = signal<Record<string, SavedSettings>>(loadJson(BRANCHES_KEY, {}));

  private settingsKey(path: string) {
    return `${this.folderName()}/${path}`;
  }

  protected pick(role: Role, name: string) {
    this.updateWorkspace((w) => ({ ...w, selection: { ...w.selection, [role]: name } }));
  }

  protected async export(format: ExportFormat) {
    const el = this.report()?.nativeElement;
    if (!el) return;
    this.exporting.set(true);
    try {
      const project = this.projectName()?.replace(/\//g, '-');
      const name = ['rapport-release', project, new Date().toISOString().slice(0, 10)].filter(Boolean).join('-');
      await exportReport(el, format, name);
    } catch (e) {
      alert(`Export impossible : ${e instanceof Error ? e.message : e}`);
    } finally {
      this.exporting.set(false);
    }
  }

  protected ignoreCommit(id: string) {
    this.updateIgnored((s) => s.add(id));
  }

  protected restoreCommit(id: string) {
    this.updateIgnored((s) => s.delete(id));
  }

  private updateIgnored(change: (s: Set<string>) => unknown) {
    const next = new Set(this.ignoredIds());
    change(next);
    this.ignoredIds.set(next);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
    } catch {
      // stockage indisponible : le choix ne vaut que pour cette session
    }
  }

  protected setRoot(branch: string, role: Role) {
    this.updateWorkspace((w) => ({ ...w, overrides: { ...w.overrides, [branch]: role } }));
  }

  protected async loadFile(event: Event) {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) this.raw.set(await file.text());
  }
}
