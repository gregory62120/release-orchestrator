import { compareVersions, type VersionInfo } from './analysis';
import type { DirEntry } from './folder-source';
import type { ParsedGraph, Role } from './models';

/** Une ligne `CLE=tag` d'un fichier de versions. */
export interface TagEntry {
  key: string;
  tag: string;
  /** Chemin du fichier dans le projet des tags. */
  file: string;
}

export interface TagFiles {
  files: TagFile[];
  /** Noms de tous les fichiers du projet des tags (sans extension), pour proposer un nom à la main. */
  available: string[];
}

export interface TagFile {
  /** Nom du projet auquel le fichier correspond, en minuscules. */
  name: string;
  path: string;
  entries: TagEntry[];
}

export const projectName = (path: string) => path.split('/').pop()!.toLowerCase();

export const optionId = (e: TagEntry) => `${e.file}::${e.key}`;

const MAX_DEPTH = 6;
const MAX_FILE_BYTES = 1_000_000;

/** Lignes `CLE=valeur` ; commentaires (`#`, `;`, `//`) et lignes vides ignorés. */
export function parseVersions(text: string): { key: string; tag: string }[] {
  const out: { key: string; tag: string }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^(#|;|\/\/)/.test(line)) continue;
    const at = line.indexOf('=');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const tag = line.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    if (key && tag) out.push({ key, tag });
  }
  return out;
}

/**
 * Lit les fichiers du projet des tags dont le nom (avec ou sans extension) est celui d'un projet.
 * `names` : noms de projets en minuscules.
 */
export async function readTagFiles(root: DirEntry, names: ReadonlySet<string>): Promise<TagFiles> {
  const found: TagFile[] = [];
  const available = new Set<string>();
  const visit = async (dir: DirEntry, folder: string, depth: number) => {
    for (const [name, entry] of await dir.entries()) {
      if (name.startsWith('.')) continue;
      if (entry.kind === 'dir') {
        if (name !== 'node_modules' && depth < MAX_DEPTH) await visit(entry, folder ? `${folder}/${name}` : name, depth + 1);
        continue;
      }
      const lower = name.toLowerCase();
      const withoutExtension = lower.includes('.') ? lower.slice(0, lower.lastIndexOf('.')) : lower;
      available.add(name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name);
      const match = [lower, withoutExtension].find((n) => names.has(n));
      if (!match) continue;
      const file = await entry.file();
      if (file.size > MAX_FILE_BYTES) continue;
      const path = folder ? `${folder}/${name}` : name;
      const entries = parseVersions(await file.text()).map((e) => ({ ...e, file: path }));
      found.push({ name: match, path, entries });
    }
  };
  await visit(root, '', 0);
  return { files: found.sort((a, b) => a.path.localeCompare(b.path)), available: [...available].sort((a, b) => a.localeCompare(b)) };
}

/** Date du dernier `git fetch` du projet des tags (fichier FETCH_HEAD), si connue. */
export async function lastFetch(root: DirEntry): Promise<number | undefined> {
  const git = (await root.entries()).get('.git');
  if (git?.kind !== 'dir') return undefined;
  const head = (await git.entries()).get('FETCH_HEAD');
  return head?.kind === 'file' ? (await head.file()).lastModified : undefined;
}

export type TagKind = 'ok' | 'behind' | 'ahead' | 'unknown' | 'untagged';

export interface TagStatus {
  kind: TagKind;
  expected: string;
  lastTag?: string;
  /** Le tag attendu existe quelque part dans le projet. */
  exists: boolean;
  /** Le tag attendu est dans l'historique de la branche. */
  onBranch: boolean;
  message: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Le numéro de version d'un tag : sans le nom du projet qui le précède (`test-ui-2027.01.07`, `Test-UI_2027.01.07`)
 * ni le `v` (`v1.2.0`).
 */
export function bareTag(tag: string, project: string | string[]): string {
  // Le nom le plus long d'abord : « api-gateway » avant « api ».
  const names = [project].flat().filter(Boolean).sort((a, b) => b.length - a.length);
  const prefix = names.length ? new RegExp(`^(?:${names.map(escape).join('|')})[-_./ ]*`, 'i') : undefined;
  return (prefix ? tag.replace(prefix, '') : tag).replace(/^v/i, '');
}

/** « À jour » : le dernier tag de la branche est exactement le tag attendu. */
export function checkTag(graph: ParsedGraph, info: VersionInfo, expected: string, project: string | string[] = ''): TagStatus {
  const same = (a: string, b: string) => a === b || bareTag(a, project) === bareTag(b, project);
  const holders = graph.commits.filter((c) => c.tags.some((t) => same(t, expected)));
  const exists = holders.length > 0;
  const ancestors = new Set<string>();
  const stack = [info.tip];
  while (stack.length) {
    const id = stack.pop()!;
    if (ancestors.has(id)) continue;
    ancestors.add(id);
    stack.push(...(graph.byId.get(id)?.parents ?? []));
  }
  const onBranch = holders.some((c) => ancestors.has(c.id));
  const base = { expected, lastTag: info.lastTag, exists, onBranch };
  const where = exists
    ? onBranch
      ? ' (tag présent dans l’historique de la branche)'
      : ' (tag présent dans le projet, mais pas sur cette branche)'
    : ' (tag absent du projet)';

  const latest = info.history[0];
  if (!info.lastTag || !latest) {
    return { ...base, kind: 'untagged', message: `Aucun tag sur la branche, attendu ${expected}${where}` };
  }
  if ([latest.tag, ...latest.otherTags].some((t) => same(t, expected))) {
    const since = info.commitsSince ? ` · +${info.commitsSince} commit(s) depuis le tag` : '';
    return { ...base, kind: 'ok', message: `À jour : ${info.lastTag}${since}` };
  }
  const order = compareVersions(bareTag(info.lastTag, project), bareTag(expected, project));
  if (Number.isNaN(order)) {
    return { ...base, kind: 'unknown', message: `Versions non comparables : dernier tag ${info.lastTag}, attendu ${expected}${where}` };
  }
  return order < 0
    ? { ...base, kind: 'behind', message: `En retard : dernier tag ${info.lastTag}, attendu ${expected}${where}` }
    : { ...base, kind: 'ahead', message: `En avance : dernier tag ${info.lastTag}, attendu ${expected}${where}` };
}

export interface TagRole {
  role: Role;
  branch: string;
  selected?: TagEntry;
  status?: TagStatus;
}

export interface TagRow {
  path: string;
  /** Nom saisi à la main pour retrouver le fichier. */
  alias?: string;
  /** Nom effectivement cherché dans le projet des tags. */
  lookup: string;
  files: TagFile[];
  /** Toutes les lignes proposées, tous fichiers confondus. */
  options: TagEntry[];
  roles: TagRole[];
}
