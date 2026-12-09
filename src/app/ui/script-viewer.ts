import { Component, input, linkedSignal, signal } from '@angular/core';

/** Affiche le contenu d'un script, avec copie dans le presse-papier. */
@Component({
  selector: 'app-script-viewer',
  host: { class: 'block min-w-0' },
  template: `
    <button
      type="button"
      class="cursor-pointer text-sm text-indigo-700 underline"
      [attr.aria-expanded]="open()"
      (click)="open.set(!open())"
    >
      {{ open() ? 'Masquer' : 'Afficher' }} {{ paste() && !hint() ? 'la version à coller dans PowerShell' : name() }}
    </button>
    @if (open()) {
      <div class="mt-2 flex flex-wrap items-center justify-between gap-2">
        <span class="text-xs text-slate-500">
          @if (hint(); as text) {
            {{ text }}
          } @else if (paste()) {
            Dans PowerShell, placez-vous dans le dossier des projets (<code>cd</code>), collez puis appuyez sur Entrée.
          } @else {
            À enregistrer dans un fichier puis lancer avec <code>{{ run() }} {{ name() }}</code>, pas à coller dans le
            terminal.
          }
        </span>
        <button
          type="button"
          class="cursor-pointer rounded-lg bg-white px-2.5 py-1 text-xs font-medium text-slate-700 ring-1 ring-slate-300 hover:bg-slate-100"
          (click)="copy()"
        >
          {{ state() || (hint() ? 'Copier' : paste() ? 'Copier pour le terminal' : 'Copier le script') }}
        </button>
      </div>
      <pre
        tabindex="0"
        class="mt-2 max-h-96 overflow-auto rounded-lg bg-slate-900 p-3 text-xs leading-5 text-slate-100"
      >{{ content() }}</pre>
    }
  `,
})
export class ScriptViewer {
  readonly name = input.required<string>();
  readonly content = input.required<string>();
  /** Commande qui lance le fichier. */
  readonly run = input.required<string>();
  /** Le contenu se colle directement dans le terminal. */
  readonly paste = input(false);
  /** Remplace la consigne d'utilisation par défaut. */
  readonly hint = input<string>();
  protected readonly open = signal(false);
  /** Le libellé « Copié » disparaît dès que le script change. */
  protected readonly state = linkedSignal({ source: () => this.content(), computation: () => '' });

  protected async copy() {
    try {
      await navigator.clipboard.writeText(this.content());
      this.state.set('Copié ✓');
    } catch {
      this.state.set('Copie impossible');
    }
  }
}
