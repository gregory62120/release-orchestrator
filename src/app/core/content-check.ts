import { Buffer } from 'buffer';
import git from 'isomorphic-git';
import { diffIndices } from 'node-diff3';
import type { DirEntry } from './folder-source';
import { readOnlyFs } from './git-loader';
import type { ParsedGraph } from './models';
import { merge } from './pom';
import type { FileDiff, FileState, Verdict } from './verdict';

(globalThis as { Buffer?: unknown }).Buffer ??= Buffer;

/** Au-delà, un fichier est comparé en bloc (comme un binaire). */
const MAX_TEXT_BYTES = 1_000_000;
/** Nombre de commits de la cible examinés pour retrouver le même diff. */
const MAX_CANDIDATES = 3000;
const MAX_LINES_SHOWN = 40;

interface Entry {
  oid: string;
  mode: string;
}

interface Change {
  path: string;
  before?: Entry;
  after?: Entry;
}

interface Patch {
  /** Empreinte des lignes ajoutées / retirées, sans les numéros de ligne ni les espaces. */
  id: string;
  /** Empreinte du diff inverse, pour reconnaître un revert. */
  reverse: string;
}

const same = (a?: Entry, b?: Entry) => a?.oid === b?.oid && a?.mode === b?.mode;

/** Compare le contenu des commits d'un dépôt. Les lectures sont mises en cache. */
export function contentChecker(gitDir: DirEntry, graph: ParsedGraph) {
  const repo = { fs: readOnlyFs(gitDir), gitdir: '/git', cache: {} };
  const memo = <T>(load: (key: string) => Promise<T>) => {
    const cache = new Map<string, Promise<T>>();
    return (key: string) => cache.get(key) ?? cache.set(key, load(key)).get(key)!;
  };

  const commit = memo(async (id) => {
    const oid = await git.expandOid({ ...repo, oid: id });
    return (await git.readCommit({ ...repo, oid })).commit;
  });

  const tree = memo(async (oid) => new Map((await git.readTree({ ...repo, oid })).tree.map((e) => [e.path, e])));

  /** Fichiers qui diffèrent entre deux arbres ; les dossiers identiques ne sont pas ouverts. */
  const compare = async (before: string | undefined, after: string | undefined, prefix: string, out: Change[]) => {
    const a = before ? await tree(before) : new Map<string, never>();
    const b = after ? await tree(after) : new Map<string, never>();
    for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      const x = a.get(name);
      const y = b.get(name);
      if (same(x, y)) continue;
      const isTree = (e?: { type: string }) => e?.type === 'tree';
      if (isTree(x) || isTree(y)) {
        await compare(isTree(x) ? x!.oid : undefined, isTree(y) ? y!.oid : undefined, `${prefix}${name}/`, out);
      }
      const file = { path: prefix + name, before: x && !isTree(x) ? x : undefined, after: y && !isTree(y) ? y : undefined };
      if (file.before || file.after) out.push(file);
    }
    return out;
  };

  /** Fichiers modifiés par un commit, par rapport à son premier parent. */
  const changes = memo(async (id) => {
    const c = await commit(id);
    const parent = c.parent[0] ? (await git.readCommit({ ...repo, oid: c.parent[0] })).commit.tree : undefined;
    return compare(parent, c.tree, '', []);
  });

  const entryAt = async (root: string, path: string): Promise<Entry | undefined> => {
    const parts = path.split('/');
    let oid = root;
    for (const [i, part] of parts.entries()) {
      const entry = (await tree(oid)).get(part);
      if (!entry) return undefined;
      if (i === parts.length - 1) return entry.type === 'tree' ? undefined : entry;
      if (entry.type !== 'tree') return undefined;
      oid = entry.oid;
    }
    return undefined;
  };

  /** Lignes d'un fichier ; undefined s'il est binaire, trop gros ou n'est pas un fichier (sous-module). */
  const lines = async (entry?: Entry): Promise<string[] | undefined> => {
    if (!entry) return [];
    if (entry.mode === '160000') return undefined;
    const { blob } = await git.readBlob({ ...repo, oid: entry.oid });
    if (blob.length > MAX_TEXT_BYTES || blob.subarray(0, 8000).includes(0)) return undefined;
    // `latin1` conserve chaque octet : la comparaison reste exacte quel que soit l'encodage.
    const text = Buffer.from(blob).toString('latin1');
    return text ? text.split(/(?<=\n)/) : [];
  };

  const patch = memo(async (id): Promise<Patch> => {
    const forward: string[] = [];
    const backward: string[] = [];
    const clean = (l: string) => l.replace(/\s+/g, '');
    for (const { path, before, after } of await changes(id)) {
      const a = await lines(before);
      const b = await lines(after);
      forward.push(`@${path}`);
      backward.push(`@${path}`);
      if (!a || !b) {
        forward.push(`${before?.oid}>${after?.oid}`);
        backward.push(`${after?.oid}>${before?.oid}`);
        continue;
      }
      if (before && after && before.mode !== after.mode) {
        forward.push(`m${before.mode}>${after.mode}`);
        backward.push(`m${after.mode}>${before.mode}`);
      }
      for (const hunk of diffIndices(a, b)) {
        const removed = hunk.buffer1Content.map(clean);
        const added = hunk.buffer2Content.map(clean);
        forward.push(...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`));
        backward.push(...added.map((l) => `-${l}`), ...removed.map((l) => `+${l}`));
      }
    }
    return { id: forward.join('\n'), reverse: backward.join('\n') };
  });

  /** Ce que donnerait l'application d'un fichier du commit sur la cible. */
  const fileState = async (change: Change, target?: Entry, choices?: Set<string>): Promise<FileState> => {
    const { before, after } = change;
    if (same(target, after)) return 'present';
    if (same(target, before)) return 'absent';
    if (!before || !after || !target) return 'conflict';
    const [base, theirs, ours] = [await lines(before), await lines(after), await lines(target)];
    if (!base || !theirs || !ours) return 'conflict';
    const merged = merge(change.path, base.join(''), ours.join(''), theirs.join(''));
    if (merged.conflict) return 'conflict';
    if (merged.kept.length) choices?.add(change.path);
    // Écarter la version du commit ne veut pas dire qu'elle est reportée.
    if (merged.versionOnly) return 'version';
    // La fusion ne change rien à la cible : la modification y est déjà.
    return merged.text === ours.join('') ? 'present' : 'absent';
  };

  const preview = async ({ before, after }: Change): Promise<string[]> => {
    const a = await lines(before);
    const b = await lines(after);
    if (!a || !b) return ['(fichier binaire ou trop gros)'];
    const decode = (l: string) => Buffer.from(l, 'latin1').toString('utf8').replace(/\r?\n$/, '');
    const out = diffIndices(a, b).flatMap((h) => [
      `@@ ligne ${h.buffer1[0] + 1}`,
      ...h.buffer1Content.map((l) => `-${decode(l)}`),
      ...h.buffer2Content.map((l) => `+${decode(l)}`),
    ]);
    return out.length > MAX_LINES_SHOWN ? [...out.slice(0, MAX_LINES_SHOWN), '…'] : out;
  };

  const ancestors = (tip: string) => {
    const seen = new Set<string>();
    const stack = [tip];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(graph.byId.get(id)?.parents ?? []));
    }
    return seen;
  };

  /** Cherche sur la cible, du plus récent au plus ancien, le même diff ou son inverse. */
  const findPatch = async (id: string, tip: string) => {
    const wanted = await patch(id);
    const paths = (await changes(id)).map((c) => c.path).join('\n');
    const known = ancestors(id);
    const reachable = ancestors(tip);
    const candidates = graph.commits
      .filter((c) => reachable.has(c.id) && !known.has(c.id) && c.parents.length < 2)
      .slice(0, MAX_CANDIDATES);
    for (const candidate of candidates) {
      // Comparer la liste des fichiers évite de lire le contenu de la plupart des commits.
      if ((await changes(candidate.id)).map((c) => c.path).join('\n') !== paths) continue;
      const other = (await patch(candidate.id)).id;
      if (other === wanted.id) return { id: candidate.id, reverted: false };
      if (other === wanted.reverse) return { id: candidate.id, reverted: true };
    }
    return undefined;
  };

  /**
   * Le commit `id` est-il déjà reporté sur la branche dont la tête est `tip` ?
   * `sameMessage` : commit de la cible portant le même message, s'il existe.
   */
  return async function check(id: string, tip: string, sameMessage?: string): Promise<Verdict> {
    const target = (await commit(tip)).tree;
    const files: FileDiff[] = [];
    /** Fichiers où la version de la cible et celle du commit s'opposent. */
    const choices = new Set<string>();
    for (const change of await changes(id)) {
      const state = await fileState(change, await entryAt(target, change.path), choices);
      files.push({ path: change.path, state, lines: state === 'present' ? [] : await preview(change) });
    }
    const { id: fingerprint } = await patch(id);
    const result = (kind: Verdict['kind'], matchId?: string): Verdict => ({ kind, matchId, files, patch: fingerprint, versionChoice: choices.size > 0 });

    if (files.every((f) => f.state === 'present')) return result('content', sameMessage);
    const found = await findPatch(id, tip);
    // Même diff dans l'historique : reporté, même si les lignes ont évolué depuis.
    if (found && !found.reverted) return result('patch', found.id);
    if (found) return result('reverted', found.id);
    if (files.every((f) => f.state === 'present' || f.state === 'version')) return result('version', sameMessage);
    // Un message identique sans aucun fichier commun désigne un autre travail (« fix typo »).
    if (sameMessage) {
      const touched = new Set((await changes(sameMessage)).map((c) => c.path));
      if (files.some((f) => touched.has(f.path))) return result('differs', sameMessage);
    }
    if (files.some((f) => f.state === 'present')) return result('partial');
    return result(files.some((f) => f.state === 'conflict') ? 'conflict' : 'missing');
  };
}
