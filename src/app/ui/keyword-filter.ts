import { Component, computed, model, signal } from '@angular/core';

const HISTORY_KEY = 'release-orchestrator.keyword-history';
const MAX_HISTORY = 30;

export const splitKeywords = (text: string) =>
  text
    .split(/[,;\n]/)
    .map((k) => k.trim())
    .filter(Boolean);

function loadHistory(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]');
    return Array.isArray(saved) ? saved.filter((k) => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

const same = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();

/** Champ des mots-clés à ignorer, avec reprise de ceux déjà saisis. */
@Component({
  selector: 'app-keyword-filter',
  host: { class: 'block' },
  template: `
    <label class="block">
      <span class="text-sm font-medium text-slate-700">Ignorer les commits contenant un mot-clé</span>
      <input
        type="text"
        class="mt-2 w-full rounded-lg border-0 bg-slate-50 px-3 py-2 text-sm ring-1 ring-slate-300 focus:ring-2 focus:ring-indigo-500 focus:outline-none"
        placeholder="ex : [skip-pick], bump version, wip (séparés par des virgules)"
        [value]="text()"
        (input)="text.set($any($event.target).value)"
        (change)="remember()"
      />
    </label>

    @if (history().length) {
      <div class="mt-3 flex flex-wrap items-center gap-2">
        <span class="text-xs text-slate-500">Déjà saisis :</span>
        @for (k of history(); track k) {
          <span
            class="inline-flex items-center rounded-full text-xs ring-1"
            [class]="isActive(k) ? 'bg-indigo-600 text-white ring-indigo-600' : 'bg-white text-slate-700 ring-slate-300'"
          >
            <button type="button" class="cursor-pointer py-1 pr-1 pl-3" [attr.aria-pressed]="isActive(k)" (click)="toggle(k)">
              {{ k }}
            </button>
            <button
              type="button"
              class="cursor-pointer py-1 pr-2 pl-1 opacity-60 hover:opacity-100"
              [attr.aria-label]="'Oublier ' + k"
              title="Oublier ce mot-clé"
              (click)="forget(k)"
            >
              ×
            </button>
          </span>
        }
      </div>
    }
  `,
})
export class KeywordFilter {
  readonly text = model.required<string>();
  protected readonly history = signal(loadHistory());
  private readonly active = computed(() => splitKeywords(this.text()));

  protected isActive(keyword: string) {
    return this.active().some(same(keyword));
  }

  protected toggle(keyword: string) {
    const next = this.isActive(keyword)
      ? this.active().filter((k) => !same(keyword)(k))
      : [...this.active(), keyword];
    this.text.set(next.join(', '));
  }

  /** Appelé quand la saisie est validée (Entrée ou sortie du champ), pas à chaque frappe. */
  protected remember() {
    const fresh = this.active().filter((k) => !this.history().some(same(k)));
    if (fresh.length) this.save([...new Set([...fresh, ...this.history()])].slice(0, MAX_HISTORY));
  }

  protected forget(keyword: string) {
    if (this.isActive(keyword)) this.toggle(keyword);
    this.save(this.history().filter((k) => k !== keyword));
  }

  private save(history: string[]) {
    this.history.set(history);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    } catch {
      // stockage indisponible : l'historique ne vaut que pour cette session
    }
  }
}
