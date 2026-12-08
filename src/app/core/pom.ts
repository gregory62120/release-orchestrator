import { diff3Merge } from 'node-diff3';

/**
 * Fusion à trois voies, avec une règle pour les `pom.xml` : quand la cible a sa propre version du projet
 * ou du `<parent>`, elle la garde, et le reste du commit est appliqué. Les versions des dépendances,
 * plugins et propriétés ne sont jamais résolues automatiquement.
 */
const SLOTS = [
  { path: 'project/parent/version', label: 'version du <parent>' },
  { path: 'project/version', label: 'version du projet' },
];

const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w.:-]+)(?:\s[^<>]*?)?(\/?)>/g;

/** Position du texte de l'élément désigné par son chemin depuis la racine. */
function locate(xml: string, path: string): { start: number; end: number } | undefined {
  const stack: string[] = [];
  let start = -1;
  for (const m of xml.matchAll(TOKEN)) {
    const [token, closing, name, selfClosing] = m;
    if (!name || selfClosing) continue;
    if (closing) {
      if (start >= 0 && stack.join('/') === path) return { start, end: m.index };
      stack.pop();
    } else {
      stack.push(name);
      if (stack.join('/') === path) start = m.index + token.length;
    }
  }
  return undefined;
}

const read = (xml: string, path: string) => {
  const at = locate(xml, path);
  return at && xml.slice(at.start, at.end);
};

const write = (xml: string, path: string, value: string) => {
  const at = locate(xml, path)!;
  return xml.slice(0, at.start) + value + xml.slice(at.end);
};

export interface Merge {
  conflict: boolean;
  text: string;
  /** Versions de la cible conservées à la place de celles du commit. */
  kept: string[];
}

const lines = (text: string) => (text ? text.split(/(?<=\n)/) : []);

export function merge(fileName: string, base: string, ours: string, theirs: string): Merge {
  const kept: string[] = [];
  if (fileName.split('/').pop() === 'pom.xml') {
    for (const { path, label } of SLOTS) {
      const [b, o, t] = [read(base, path), read(ours, path), read(theirs, path)];
      // La cible n'a pas touché à cette version : le commit s'applique normalement.
      if (b === undefined || o === undefined || t === undefined || b === o) continue;
      base = write(base, path, o);
      theirs = write(theirs, path, o);
      if (t !== o) kept.push(`${label} ${o.trim()} conservée (le commit avait ${t.trim()})`);
    }
  }
  const out: string[] = [];
  for (const region of diff3Merge(lines(ours), lines(base), lines(theirs), { excludeFalseConflicts: true })) {
    if (!region.ok) return { conflict: true, text: ours, kept: [] };
    out.push(...region.ok);
  }
  return { conflict: false, text: out.join(''), kept };
}
