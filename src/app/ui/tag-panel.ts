import { Component, input, output } from '@angular/core';
import { ROLE_LABEL, type Role } from '../core/models';
import { ROLE_CHIP } from '../core/role-style';
import { optionId, projectName, type TagEntry, type TagRow } from '../core/tag-versions';

const COLUMNS: Role[] = ['dev', 'patch', 'tnr'];

/** Tableau de choix de la version cible, par projet et par branche. */
@Component({
  selector: 'app-tag-panel',
  host: { class: 'block' },
  template: `
    <datalist id="tag-file-names">
      @for (n of available(); track n) {
        <option [value]="n"></option>
      }
    </datalist>
    <div class="overflow-x-auto">
      <table class="w-full text-left text-sm">
        <thead class="text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th class="px-4 py-2 font-medium">Projet</th>
            @for (c of columns; track c) {
              <th class="px-3 py-2 font-medium">{{ label[c] }}</th>
            }
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          @for (row of rows(); track row.path) {
            <tr class="align-top" [class]="outdated(row) ? 'bg-rose-50/70' : ''">
              <td class="px-4 py-3">
                <span class="font-mono font-semibold">{{ row.path }}</span>
                @if (row.files.length) {
                  <span class="block text-xs text-slate-500">{{ filesLabel(row) }}</span>
                } @else {
                  <span class="block text-xs text-amber-700">
                    Aucun fichier « {{ row.lookup }} » dans le projet des tags
                  </span>
                }
                <input
                  type="text"
                  list="tag-file-names"
                  class="mt-1 w-44 rounded-md border-0 bg-white px-2 py-1 text-xs ring-1 ring-slate-300 placeholder:text-slate-400"
                  [class.ring-indigo-500]="!!row.alias"
                  [value]="row.alias ?? ''"
                  [placeholder]="'Nom du fichier : ' + name(row.path)"
                  [attr.aria-label]="'Nom du fichier de ' + row.path + ' dans le projet des tags'"
                  title="Nom du fichier dans le projet des tags, si différent du nom du projet. Vide : nom du projet."
                  (change)="alias.emit({ path: row.path, value: $any($event.target).value })"
                />
              </td>
              @for (c of columns; track c) {
                <td class="px-3 py-3">
                  @if (roleOf(row, c); as r) {
                    <code class="block text-xs text-slate-500">{{ r.branch }}</code>
                    <select
                      class="mt-1 max-w-56 rounded-md border-0 bg-white px-2 py-1 text-xs ring-1 ring-slate-300 disabled:opacity-50"
                      [disabled]="!row.options.length"
                      [attr.aria-label]="'Version cible ' + label[c] + ' de ' + row.path"
                      (change)="choose.emit({ path: row.path, role: c, value: $any($event.target).value })"
                    >
                      <option value="" [selected]="!r.selected">— aucune —</option>
                      @for (o of row.options; track id(o)) {
                        <option [value]="id(o)" [selected]="!!r.selected && id(r.selected) === id(o)">
                          {{ optionLabel(o, row) }}
                        </option>
                      }
                    </select>
                    @if (r.status; as s) {
                      <p class="mt-1 text-xs font-medium" [class]="s.kind === 'ok' ? 'text-emerald-700' : 'text-rose-700'">
                        {{ s.kind === 'ok' ? '✓' : '✗' }} {{ s.message }}
                      </p>
                    }
                  } @else {
                    <span class="text-slate-400">—</span>
                  }
                </td>
              }
            </tr>
          } @empty {
            <tr>
              <td class="px-4 py-4 text-sm text-slate-500" [attr.colspan]="columns.length + 1">Aucun projet pris en compte.</td>
            </tr>
          }
        </tbody>
      </table>
    </div>
  `,
})
export class TagPanel {
  readonly rows = input.required<TagRow[]>();
  /** Noms de fichiers du projet des tags, proposés à la saisie. */
  readonly available = input<string[]>([]);
  readonly alias = output<{ path: string; value: string }>();
  readonly choose = output<{ path: string; role: Role; value: string }>();

  protected readonly columns = COLUMNS;
  protected readonly label = ROLE_LABEL;
  protected readonly id = optionId;
  protected readonly name = projectName;

  protected roleOf(row: TagRow, role: Role) {
    return row.roles.find((r) => r.role === role);
  }

  protected outdated(row: TagRow) {
    return row.roles.some((r) => r.status && r.status.kind !== 'ok');
  }

  /** Plusieurs fichiers (un par dossier) : le nom du fichier est rappelé dans la liste. */
  protected optionLabel(o: TagEntry, row: TagRow) {
    return row.files.length > 1 ? `${o.key} → ${o.tag} (${o.file})` : `${o.key} → ${o.tag}`;
  }

  protected filesLabel(row: TagRow) {
    return row.files.map((f) => f.path).join(' · ');
  }
}

/** Résultat de la vérification des tags, pour le rapport (lecture seule). */
@Component({
  selector: 'app-tag-report',
  host: { class: 'block' },
  template: `
    <section class="overflow-hidden rounded-xl bg-white shadow-sm ring-1 ring-slate-200">
      <header class="border-b border-slate-200 bg-slate-50 px-5 py-3">
        <h3 class="text-sm font-semibold text-slate-900">Versions attendues (projet des tags)</h3>
      </header>
      <table class="w-full text-left text-sm">
        <thead class="text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th class="px-5 py-2 font-medium">Branche</th>
            <th class="px-3 py-2 font-medium">Version cible</th>
            <th class="px-3 py-2 font-medium">État</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-100">
          @for (r of chosen(); track r.role) {
            <tr [class]="r.status && r.status.kind !== 'ok' ? 'bg-rose-50/70' : ''">
              <td class="px-5 py-2">
                <span class="rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1" [class]="chip[r.role]">
                  {{ label[r.role] }}
                </span>
                <code class="ml-2 text-xs text-slate-500">{{ r.branch }}</code>
              </td>
              <td class="px-3 py-2 font-mono text-xs">{{ r.selected!.key }} → {{ r.selected!.tag }}</td>
              <td class="px-3 py-2" [class]="r.status?.kind === 'ok' ? 'text-emerald-700' : 'font-medium text-rose-700'">
                {{ r.status?.kind === 'ok' ? '✓' : '✗' }} {{ r.status?.message }}
              </td>
            </tr>
          }
        </tbody>
      </table>
    </section>
  `,
})
export class TagReport {
  readonly row = input.required<TagRow>();
  protected readonly label = ROLE_LABEL;
  protected readonly chip = ROLE_CHIP;

  protected chosen() {
    return this.row().roles.filter((r) => r.selected);
  }
}
