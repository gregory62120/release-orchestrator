import { Component, computed, input, output } from '@angular/core';
import type { Analysis } from '../core/analysis';
import { ROLE_LABEL, type Role } from '../core/models';
import { CopyButton } from './copy-button';

export interface ProjectSummary {
  path: string;
  /** Erreur de lecture du dépôt. */
  error?: string;
  /** Absent tant que les branches de référence ne sont pas déterminées. */
  analysis?: Analysis;
  branches?: string;
  warnings: number;
  /** Écarté par l'utilisateur : ni comparé, ni proposé au cherry-pick. */
  excluded?: boolean;
}

/** Colonnes de la synthèse : seules patch et dev reçoivent des cherry-picks. */
const TARGETS: Role[] = ['dev', 'patch'];

@Component({
  selector: 'app-projects-overview',
  host: { class: 'block' },
  imports: [CopyButton],
  template: `
    <section class="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <header class="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50 px-5 py-3">
        <h3 class="text-sm font-semibold text-slate-900">Synthèse des projets</h3>
        <span class="text-xs text-slate-500">{{ included() }} / {{ selectable().length }} projet(s) pris en compte</span>
        <button type="button" class="cursor-pointer text-xs text-indigo-700 underline" (click)="select(true)">
          Tout sélectionner
        </button>
        <button type="button" class="cursor-pointer text-xs text-indigo-700 underline" (click)="select(false)">
          Tout désélectionner
        </button>
        <span class="ml-auto"><app-copy-button [table]="t" /></span>
      </header>
      <div class="overflow-x-auto">
        <table #t class="w-full text-left text-sm">
          <thead class="text-xs uppercase tracking-wide text-slate-500">
            <tr>
              <th class="px-5 py-2 font-medium">Projet</th>
              <th class="px-3 py-2 font-medium">État</th>
              @for (r of targets; track r) {
                <th class="px-3 py-2 font-medium">À picker sur {{ label[r] }}</th>
              }
              @if (tagStats()) {
                <th class="px-3 py-2 font-medium">Versions (tags)</th>
              }
              <th class="px-3 py-2 font-medium">Branches de référence</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-slate-100">
            @for (p of projects(); track p.path) {
              <tr [class]="p.path === active() ? 'bg-indigo-50' : ''">
                <td class="whitespace-nowrap px-5 py-2">
                  <input
                    type="checkbox"
                    class="mr-2 size-4 align-middle accent-indigo-600"
                    [attr.aria-label]="'Prendre en compte ' + p.path"
                    [checked]="!p.excluded && !p.error"
                    [disabled]="!!p.error"
                    (change)="include.emit({ paths: [p.path], included: $any($event.target).checked })"
                  />
                  <button
                    type="button"
                    (click)="open.emit(p.path)"
                    [disabled]="!!p.error"
                    class="cursor-pointer text-left font-mono text-sm font-semibold text-indigo-700 hover:underline disabled:cursor-default disabled:text-slate-500 disabled:no-underline"
                  >
                    {{ p.path }}
                  </button>
                </td>
                <td class="px-3 py-2">
                  @if (p.error) {
                    <span class="text-rose-700">{{ p.error }}</span>
                  } @else if (p.excluded) {
                    <span class="text-slate-400">Non pris en compte</span>
                  } @else if (!p.analysis) {
                    <span class="text-amber-700">Branches à choisir</span>
                  } @else if (p.analysis.totals.missing) {
                    <span class="font-semibold text-rose-600">✗ {{ p.analysis.totals.missing }} manquant(s)</span>
                  } @else {
                    <span class="text-emerald-600">✓ À jour</span>
                  }
                  @if (!p.excluded && unsure(p); as n) {
                    <span class="ml-1 text-xs text-amber-700">dont {{ n }} à vérifier</span>
                  }
                  @if (p.warnings) {
                    <span class="ml-1 text-xs text-amber-700">⚠ {{ p.warnings }} avertissement(s)</span>
                  }
                </td>
                @for (r of targets; track r) {
                  <td class="px-3 py-2 text-slate-700">{{ p.analysis && !p.excluded ? p.analysis.todo[r].length : '—' }}</td>
                }
                @if (tagStats(); as stats) {
                  <td class="px-3 py-2">
                    @if (!stats[p.path]) {
                      <span class="text-slate-400">—</span>
                    } @else if (!stats[p.path].files) {
                      <span class="text-xs text-amber-700">Aucun fichier de versions</span>
                    } @else if (!stats[p.path].checked) {
                      <span class="text-xs text-slate-400">Aucune version choisie</span>
                    } @else if (stats[p.path].issues) {
                      <span class="font-semibold text-rose-600">✗ {{ stats[p.path].issues }} pas à jour</span>
                    } @else {
                      <span class="text-emerald-600">✓ À jour</span>
                    }
                  </td>
                }
                <td class="px-3 py-2 font-mono text-xs text-slate-500">{{ p.branches }}</td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    </section>
  `,
})
export class ProjectsOverview {
  readonly projects = input.required<ProjectSummary[]>();
  readonly active = input<string>();
  /** Résultat de la vérification des tags par projet ; absent tant que le projet des tags n'est pas chargé. */
  readonly tagStats = input<Record<string, { files: number; checked: number; issues: number }>>();
  readonly open = output<string>();
  readonly include = output<{ paths: string[]; included: boolean }>();

  /** Les dépôts illisibles ne peuvent pas être sélectionnés. */
  protected readonly selectable = computed(() => this.projects().filter((p) => !p.error));
  protected readonly included = computed(() => this.selectable().filter((p) => !p.excluded).length);

  protected select(included: boolean) {
    this.include.emit({ paths: this.selectable().map((p) => p.path), included });
  }

  protected readonly targets = TARGETS;
  protected readonly label = ROLE_LABEL;

  protected unsure(p: ProjectSummary) {
    const targets = p.analysis?.sources.flatMap((s) => s.checks.flatMap((c) => c.targets.map((t) => ({ c, t })))) ?? [];
    const keys = targets.filter(({ t }) => t.verdict?.kind === 'differs' || t.verdict?.kind === 'version').map(({ c, t }) => `${c.commit.id}>${t.role}`);
    return new Set(keys).size;
  }
}
