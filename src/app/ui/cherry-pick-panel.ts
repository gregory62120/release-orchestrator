import { Component, computed, input, linkedSignal, output, signal, type WritableSignal } from '@angular/core';
import { buildPushScript, buildScript, pickKey, type PickCommit, type PickTarget } from '../core/cherry-plan';
import type { PickResult } from '../core/git-writer';
import { ROLE_LABEL } from '../core/models';
import { buildPowerShellPushScript, buildPowerShellScript, toPasteable } from '../core/powershell-script';
import { ROLE_CHIP } from '../core/role-style';
import { ScriptViewer } from './script-viewer';

const STORAGE_KEY = 'release-orchestrator.committer';

type Shell = 'bash' | 'powershell';

const SHELLS: { id: Shell; label: string; extension: string; run: string }[] = [
  { id: 'bash', label: 'Bash (macOS, Linux, Git Bash)', extension: 'sh', run: 'bash' },
  { id: 'powershell', label: 'PowerShell (Windows)', extension: 'ps1', run: 'powershell -ExecutionPolicy Bypass -File' },
];

function loadCommitter(): { name: string; email: string } {
  try {
    return { name: '', email: '', ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') };
  } catch {
    return { name: '', email: '' };
  }
}

@Component({
  selector: 'app-cherry-pick-panel',
  host: { class: 'block' },
  imports: [ScriptViewer],
  template: `
    @if (targets().length || results().length) {
      <section class="space-y-4 rounded-xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
        <h3 class="text-sm font-semibold text-slate-900">Appliquer les cherry-picks manquants</h3>

        @if (results().length) {
          <ul class="space-y-2 rounded-lg bg-slate-50 p-3 text-sm ring-1 ring-slate-200" role="status">
            @for (r of results(); track r.path + r.branch) {
              <li>
                <code class="font-semibold">{{ r.path }} → {{ r.branch }}</code> : {{ r.applied }} commit(s) appliqué(s)
                @if (r.previous) {
                  <span class="block text-xs text-slate-500">
                    Annuler : <code>git branch -f {{ r.branch }} {{ r.previous }}</code>
                  </span>
                }
                @for (k of r.resolved; track $index) {
                  <span class="block text-xs text-amber-700">Résolu automatiquement — {{ k }}</span>
                }
                @for (p of r.problems; track $index) {
                  <span class="block text-xs text-rose-700">{{ p }}</span>
                }
              </li>
            }
          </ul>
        }

        @if (pushable().length) {
          <div class="space-y-2 rounded-lg p-4 ring-1 ring-slate-200">
            <h4 class="text-sm font-semibold">Pousser les branches avancées</h4>
            @for (r of pushable(); track r.path + r.branch) {
              <label class="flex cursor-pointer items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  class="size-4 accent-indigo-600"
                  [checked]="!noPush().has(r.path + '|' + r.branch)"
                  [disabled]="pushConfirmed()"
                  (change)="toggleSet(noPush, r.path + '|' + r.branch)"
                />
                <code>{{ r.path }} → {{ r.branch }}</code>
                <span class="text-xs text-slate-500">{{ r.applied }} commit(s) appliqué(s)</span>
                @if (r.problems.length) {
                  <span class="text-xs text-rose-700">⚠ {{ r.problems.length }} commit(s) non appliqué(s)</span>
                }
              </label>
            }
            @if (!pushConfirmed()) {
              <button
                type="button"
                (click)="pushConfirmed.set(true)"
                [disabled]="!toPush().length"
                class="cursor-pointer rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Valider le push ({{ toPush().length }})
              </button>
            } @else {
              <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-700" role="radiogroup" aria-label="Type de script">
                @for (s of shells; track s.id) {
                  <label class="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      class="accent-indigo-600"
                      name="push-shell"
                      [checked]="shell().id === s.id"
                      (change)="shellId.set(s.id)"
                    />
                    {{ s.label }}
                  </label>
                }
              </div>
              <p class="text-xs text-slate-600">
                Le navigateur ne peut pas pousser : depuis <code>{{ folderName() }}</code>, lancez
                <code>{{ shell().run }} chemin/vers/{{ pushName() }}</code>. Il liste les commits et redemande confirmation pour chaque branche.
              </p>
              <button
                type="button"
                (click)="downloadPush()"
                class="cursor-pointer rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700"
              >
                Télécharger {{ pushName() }}
              </button>
              <button
                type="button"
                (click)="pushConfirmed.set(false)"
                class="ml-3 cursor-pointer text-sm text-slate-600 underline"
              >
                Modifier
              </button>
              <app-script-viewer [name]="pushName()" [run]="shell().run" [content]="shownPushScript()" [paste]="isPowerShell()" />
            }
          </div>
        }

        @if (!confirming()) {
          @if (targets().length) {
            <div class="flex flex-wrap items-center gap-3 text-xs">
              <span class="text-slate-500">{{ count() }} / {{ total() }} commit(s) sélectionné(s)</span>
              <button type="button" class="cursor-pointer text-indigo-700 underline" (click)="setAll(targets(), true)">
                Tout sélectionner
              </button>
              <button type="button" class="cursor-pointer text-indigo-700 underline" (click)="setAll(targets(), false)">
                Tout désélectionner
              </button>
            </div>
          }
          @for (t of targets(); track t.path + t.role) {
            <fieldset>
              <legend class="flex items-center gap-2 text-sm">
                <code class="font-semibold">{{ t.path }}</code>
                <span class="rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1" [class]="chip[t.role]">
                  → {{ label[t.role] }}
                </span>
                <code class="text-xs text-slate-500">{{ t.branch }}</code>
                <button type="button" class="cursor-pointer text-xs text-indigo-700 underline" (click)="setAll([t], true)">
                  Tout
                </button>
                <button type="button" class="cursor-pointer text-xs text-indigo-700 underline" (click)="setAll([t], false)">
                  Aucun
                </button>
              </legend>
              @if (overridden(t)) {
                <p class="mt-1 text-xs font-semibold text-rose-700">{{ overrideWarning }}</p>
              }
              @for (c of t.commits; track c.id) {
                <div class="flex flex-wrap items-center gap-x-3">
                <label class="mt-1 flex cursor-pointer items-center gap-2 pl-2 text-sm text-slate-700">
                  <input
                    type="checkbox"
                    class="size-4 accent-indigo-600"
                    [checked]="isChosen(t, c)"
                    (change)="toggleSet(toggled, key(t, c.id))"
                  />
                  <code class="text-xs text-slate-500">{{ c.id }}</code>
                  {{ c.subject }}
                  @if (c.note) {
                    <span class="text-xs text-amber-700">· {{ c.note }}</span>
                  }
                </label>
                @if (c.versionChoice) {
                  <select
                    class="mt-1 rounded-md border-0 bg-white px-2 py-1 text-xs ring-1 ring-slate-300"
                    [attr.aria-label]="'Version du pom pour ' + c.id"
                    (change)="chooseVersion(t, c, $any($event.target).value === 'commit')"
                  >
                    <option value="target" [selected]="!takesVersion(t, c)">Garder la version de la cible</option>
                    <option value="commit" [selected]="takesVersion(t, c)">Prendre la version du commit</option>
                  </select>
                }
                </div>
              }
            </fieldset>
          }
          @if (targets().length) {
            <button
              type="button"
              (click)="confirming.set(true)"
              [disabled]="!count()"
              class="cursor-pointer rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Valider la sélection ({{ count() }})
            </button>
          }
        } @else {
          <div class="rounded-lg bg-amber-50 p-3 text-sm text-amber-900 ring-1 ring-amber-200">
            <p class="font-semibold">{{ count() }} cherry-pick(s) à appliquer, dans cet ordre :</p>
            @for (t of chosen(); track t.path + t.role) {
              <p class="mt-2 font-mono text-xs font-semibold">{{ t.path }} → {{ t.branch }}</p>
              @if (overridden(t)) {
                <p class="text-xs font-semibold text-rose-700">{{ overrideWarning }}</p>
              }
              <ol class="list-decimal pl-6 text-xs">
                @for (c of t.commits; track c.id) {
                  <li>
                    {{ c.id }} {{ c.subject }}
                    @if (c.takeVersion) {
                      <strong>· prend la version de pom du commit</strong>
                    } @else if (c.versionChoice) {
                      <strong>· garde la version de pom de la cible</strong>
                    }
                    @if (c.note) {
                      <strong>· {{ c.note }}</strong>
                    }
                  </li>
                }
              </ol>
            }
          </div>

          <div class="grid gap-4 md:grid-cols-2">
            <div class="flex flex-col gap-3 rounded-lg p-4 ring-1 ring-slate-200">
              <h4 class="text-sm font-semibold">Script à lancer (recommandé)</h4>
              <p class="flex-1 text-xs text-slate-600">
                Utilise votre git : hooks, signature et configuration habituels. Depuis
                <code>{{ folderName() }}</code>, lancez <code>{{ shell().run }} chemin/vers/{{ pickName() }}</code>, puis rechargez le
                dossier.
              </p>
              <div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-700" role="radiogroup" aria-label="Type de script">
                @for (s of shells; track s.id) {
                  <label class="flex cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      class="accent-indigo-600"
                      name="pick-shell"
                      [checked]="shell().id === s.id"
                      (change)="shellId.set(s.id)"
                    />
                    {{ s.label }}
                  </label>
                }
              </div>
              <label class="flex cursor-pointer items-center gap-2 text-xs text-slate-700">
                <input
                  type="checkbox"
                  class="size-4 accent-indigo-600"
                  [checked]="withPush()"
                  (change)="withPush.set($any($event.target).checked)"
                />
                Proposer le push (confirmation demandée pour chaque branche)
              </label>
              <button
                type="button"
                (click)="download()"
                class="cursor-pointer rounded-lg bg-slate-900 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700"
              >
                Télécharger le script
              </button>
            </div>

            <div class="flex flex-col gap-3 rounded-lg p-4 ring-1 ring-slate-200">
              <h4 class="text-sm font-semibold">Directement depuis le navigateur</h4>
              @if (canWrite()) {
                <p class="text-xs text-slate-600">
                  Écrit dans <code>.git</code> sans toucher à vos fichiers. La branche cible ne doit pas être ouverte.
                  Hooks et signature ne sont pas appliqués, les conflits sont ignorés et listés. Le push est proposé ensuite.
                </p>
                <input
                  type="text"
                  aria-label="Nom de l'auteur du cherry-pick"
                  placeholder="Votre nom (git user.name)"
                  class="rounded-lg border-0 bg-slate-50 px-3 py-2 text-sm ring-1 ring-slate-300"
                  [value]="committer().name"
                  (input)="setCommitter('name', $any($event.target).value)"
                />
                <input
                  type="email"
                  aria-label="Email de l'auteur du cherry-pick"
                  placeholder="Votre email (git user.email)"
                  class="rounded-lg border-0 bg-slate-50 px-3 py-2 text-sm ring-1 ring-slate-300"
                  [value]="committer().email"
                  (input)="setCommitter('email', $any($event.target).value)"
                />
                <button
                  type="button"
                  (click)="apply.emit({ targets: chosen(), committer: committer() })"
                  [disabled]="busy() || !committer().name.trim() || !committer().email.trim()"
                  class="cursor-pointer rounded-lg bg-rose-600 px-3 py-2 text-sm font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {{ busy() ? 'Application…' : 'Appliquer maintenant' }}
                </button>
              } @else {
                <p class="text-xs text-slate-500">Disponible uniquement avec Chrome ou Edge.</p>
              }
            </div>
          </div>
          <app-script-viewer [name]="pickName()" [run]="shell().run" [content]="shownScript()" [paste]="isPowerShell()" />
          <button type="button" (click)="confirming.set(false)" class="cursor-pointer text-sm text-slate-600 underline">
            Modifier la sélection
          </button>
        }
      </section>
    }
  `,
})
export class CherryPickPanel {
  readonly targets = input.required<PickTarget[]>();
  readonly folderName = input.required<string>();
  readonly canWrite = input(false);
  readonly busy = input(false);
  readonly results = input<PickResult[]>([]);
  readonly apply = output<{ targets: PickTarget[]; committer: { name: string; email: string } }>();

  protected readonly label = ROLE_LABEL;
  protected readonly chip = ROLE_CHIP;
  protected readonly key = pickKey;
  /** Cases dont l'état a été inversé par rapport au choix par défaut. */
  protected readonly toggled = signal<Set<string>>(new Set());
  protected readonly committer = signal(loadCommitter());
  /** Toute modification de la liste annule la validation. */
  protected readonly confirming = linkedSignal({ source: () => this.targets(), computation: () => false });

  protected readonly chosen = computed(() =>
    this.targets()
      .map((t) => ({
        ...t,
        commits: t.commits
          .filter((c) => this.isChosen(t, c))
          .map((c) => ({ ...c, takeVersion: this.takesVersion(t, c) })),
      }))
      .filter((t) => t.commits.length),
  );
  private readonly versionFromCommit = signal<Set<string>>(new Set());

  protected takesVersion(t: PickTarget, c: PickCommit) {
    return !!c.versionChoice && this.versionFromCommit().has(pickKey(t, c.id));
  }

  protected chooseVersion(t: PickTarget, c: PickCommit, fromCommit: boolean) {
    this.versionFromCommit.update((set) => {
      const next = new Set(set);
      if (fromCommit) next.add(pickKey(t, c.id));
      else next.delete(pickKey(t, c.id));
      return next;
    });
    // Un commit « à vérifier » est coché quand on demande sa version, décoché sinon.
    if (c.unsure) this.setAll([{ ...t, commits: [c] }], fromCommit);
  }

  protected readonly overrideWarning =
    'Attention : après un commit dont vous prenez la version, les suivants peuvent changer la version sans conflit, même avec « Garder la version de la cible ». Décochez-les ou vérifiez avant de pousser.';

  /** Un commit « garder la cible » suit un commit « prendre la version » sur la même branche. */
  protected overridden(t: PickTarget) {
    const chosen = t.commits.filter((c) => this.isChosen(t, c));
    const first = chosen.findIndex((c) => this.takesVersion(t, c));
    return first >= 0 && chosen.slice(first + 1).some((c) => c.versionChoice && !this.takesVersion(t, c));
  }

  protected isChosen(t: PickTarget, c: PickCommit) {
    return !!c.unsure === this.toggled().has(pickKey(t, c.id));
  }

  protected readonly total = computed(() => this.targets().reduce((n, t) => n + t.commits.length, 0));

  protected setAll(targets: PickTarget[], chosen: boolean) {
    this.toggled.update((set) => {
      const next = new Set(set);
      for (const t of targets) {
        for (const c of t.commits) {
          // La case est inversée quand l'état voulu diffère du choix par défaut.
          if (chosen === !!c.unsure) next.add(pickKey(t, c.id));
          else next.delete(pickKey(t, c.id));
        }
      }
      return next;
    });
  }

  protected readonly count = computed(() => this.chosen().reduce((n, t) => n + t.commits.length, 0));

  protected readonly withPush = signal(true);
  protected readonly noPush = signal<Set<string>>(new Set());
  protected readonly pushable = computed(() => this.results().filter((r) => r.applied));
  protected readonly toPush = computed(() => this.pushable().filter((r) => !this.noPush().has(`${r.path}|${r.branch}`)));
  /** De nouveaux résultats demandent une nouvelle validation. */
  protected readonly pushConfirmed = linkedSignal({ source: () => this.results(), computation: () => false });

  protected toggleSet(target: WritableSignal<Set<string>>, key: string) {
    target.update((set) => {
      const next = new Set(set);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  protected setCommitter(field: 'name' | 'email', value: string) {
    this.committer.update((c) => ({ ...c, [field]: value }));
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.committer()));
    } catch {
      // stockage indisponible : à ressaisir la prochaine fois
    }
  }

  protected readonly shells = SHELLS;
  /** PowerShell proposé d'office sous Windows. */
  protected readonly shellId = signal<Shell>(navigator.userAgent.includes('Windows') ? 'powershell' : 'bash');
  protected readonly shell = computed(() => SHELLS.find((s) => s.id === this.shellId())!);
  protected readonly pickName = computed(() => `cherry-pick.${this.shell().extension}`);
  protected readonly pushName = computed(() => `push.${this.shell().extension}`);
  protected readonly script = computed(() =>
    (this.shellId() === 'powershell' ? buildPowerShellScript : buildScript)(this.chosen(), this.withPush()),
  );
  protected readonly pushScript = computed(() =>
    (this.shellId() === 'powershell' ? buildPowerShellPushScript : buildPushScript)(this.toPush()),
  );

  protected readonly isPowerShell = computed(() => this.shellId() === 'powershell');
  /** À l'écran, PowerShell est proposé sous sa forme à coller ; le fichier téléchargé reste inchangé. */
  protected readonly shownScript = computed(() => (this.isPowerShell() ? toPasteable(this.script()) : this.script()));
  protected readonly shownPushScript = computed(() =>
    this.isPowerShell() ? toPasteable(this.pushScript()) : this.pushScript(),
  );

  protected download() {
    this.save(this.pickName(), this.script());
  }

  protected downloadPush() {
    this.save(this.pushName(), this.pushScript());
  }

  private save(name: string, content: string) {
    // Windows PowerShell 5.1 a besoin du BOM pour lire les accents.
    const data = name.endsWith('.ps1') ? `\ufeff${content.replace(/\n/g, '\r\n')}` : content;
    const url = URL.createObjectURL(new Blob([data], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    URL.revokeObjectURL(url);
  }
}
