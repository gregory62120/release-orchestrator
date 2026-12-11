import { Buffer } from 'buffer';
import git from 'isomorphic-git';
import type { DirEntry, Entry } from './folder-source';
import type { BranchRef, Commit, ParsedGraph } from './models';

// isomorphic-git attend le `Buffer` de Node, absent du navigateur.
(globalThis as { Buffer?: unknown }).Buffer ??= Buffer;

const SHORT_ID = 7;

const fail = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code });

/** Système de fichiers en lecture seule, au format attendu par isomorphic-git. */
export function readOnlyFs(gitDir: DirEntry) {
  const lookup = async (path: string): Promise<Entry> => {
    let entry: Entry = gitDir;
    // Le dossier `.git` est monté sur `/git`.
    for (const part of path.split('/').filter((p) => p && p !== '.').slice(1)) {
      if (entry.kind !== 'dir') throw fail('ENOTDIR', path);
      const next: Entry | undefined = (await entry.entries()).get(part);
      if (!next) throw fail('ENOENT', path);
      entry = next;
    }
    return entry;
  };

  const stat = async (path: string) => {
    const entry = await lookup(path);
    const file = entry.kind === 'file' ? await entry.file() : undefined;
    const mtime = file?.lastModified ?? 0;
    return {
      isFile: () => !!file,
      isDirectory: () => !file,
      isSymbolicLink: () => false,
      size: file?.size ?? 0,
      mode: file ? 0o100644 : 0o040000,
      mtimeMs: mtime,
      ctimeMs: mtime,
      dev: 0,
      ino: 0,
      uid: 0,
      gid: 0,
    };
  };

  const readOnly = async (path: string): Promise<never> => {
    throw fail('EROFS', path);
  };

  return {
    promises: {
      async readFile(path: string, options?: string | { encoding?: string }) {
        const entry = await lookup(path);
        if (entry.kind !== 'file') throw fail('EISDIR', path);
        const file = await entry.file();
        const encoding = typeof options === 'string' ? options : options?.encoding;
        return encoding ? file.text() : Buffer.from(await file.arrayBuffer());
      },
      async readdir(path: string) {
        const entry = await lookup(path);
        if (entry.kind !== 'dir') throw fail('ENOTDIR', path);
        return [...(await entry.entries()).keys()];
      },
      stat,
      lstat: stat,
      readlink: readOnly,
      symlink: readOnly,
      writeFile: readOnly,
      mkdir: readOnly,
      rmdir: readOnly,
      unlink: readOnly,
    },
  };
}

interface RawCommit {
  oid: string;
  parents: string[];
  subject: string;
  time: number;
}

/** Les enfants avant leurs parents, les plus récents d'abord (comme `git log --date-order`). */
function dateOrder(commits: Map<string, RawCommit>): RawCommit[] {
  const children = new Map<string, number>();
  for (const c of commits.values()) {
    for (const p of c.parents) children.set(p, (children.get(p) ?? 0) + 1);
  }

  // File triée de la plus ancienne à la plus récente : on dépile par la fin.
  const ready: RawCommit[] = [];
  const push = (c: RawCommit) => {
    let lo = 0;
    let hi = ready.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ready[mid].time < c.time) lo = mid + 1;
      else hi = mid;
    }
    ready.splice(lo, 0, c);
  };
  for (const c of commits.values()) if (!children.has(c.oid)) push(c);

  const ordered: RawCommit[] = [];
  while (ready.length) {
    const c = ready.pop()!;
    ordered.push(c);
    for (const p of c.parents) {
      const left = children.get(p)! - 1;
      children.set(p, left);
      const parent = commits.get(p);
      if (!left && parent) push(parent);
    }
  }
  return ordered;
}

/**
 * Construit le même graph que `git log --all --decorate` à partir d'un dossier `.git` :
 * branches locales, branches distantes et tags.
 */
export async function loadGraph(gitDir: DirEntry): Promise<ParsedGraph> {
  const repo = { fs: readOnlyFs(gitDir), gitdir: '/git', cache: {} };
  const warnings: string[] = [];

  /** Suit les tags annotés jusqu'au commit ; undefined si la référence pointe ailleurs. */
  const commitOf = async (ref: string): Promise<string | undefined> => {
    let oid = await git.resolveRef({ ...repo, ref });
    for (;;) {
      const result = await git.readObject({ ...repo, oid, format: 'parsed' });
      if (result.type === 'commit') return oid;
      if (result.type !== 'tag') return undefined;
      oid = (result.object as { object: string }).object;
    }
  };

  const refs: { ref: string; name: string; kind: 'local' | 'remote' | 'tag' }[] = [];
  for (const name of await git.listBranches(repo)) {
    refs.push({ ref: `refs/heads/${name}`, name, kind: 'local' });
  }
  for (const { remote } of await git.listRemotes(repo)) {
    for (const name of await git.listBranches({ ...repo, remote })) {
      if (name !== 'HEAD') refs.push({ ref: `refs/remotes/${remote}/${name}`, name: `${remote}/${name}`, kind: 'remote' });
    }
  }
  for (const name of await git.listTags(repo)) refs.push({ ref: `refs/tags/${name}`, name, kind: 'tag' });

  const resolved: { name: string; kind: string; oid: string }[] = [];
  for (const { ref, name, kind } of refs) {
    try {
      const oid = await commitOf(ref);
      if (oid) resolved.push({ name, kind, oid });
    } catch {
      warnings.push(`Référence illisible ignorée : ${ref}`);
    }
  }

  const raw = new Map<string, RawCommit>();
  const stack = resolved.map((r) => r.oid);
  const seen = new Set<string>();
  let truncated = false;
  while (stack.length) {
    const oid = stack.pop()!;
    if (seen.has(oid)) continue;
    seen.add(oid);
    try {
      const { commit } = await git.readCommit({ ...repo, oid });
      raw.set(oid, {
        oid,
        parents: commit.parent,
        // Comme `--oneline` : le premier paragraphe du message, sur une ligne.
        subject: commit.message.trim().split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' '),
        time: commit.committer.timestamp,
      });
      stack.push(...commit.parent);
    } catch (e) {
      if ((e as { code?: string }).code !== 'NotFoundError') throw e;
      truncated = true;
    }
  }
  if (truncated) warnings.push('Historique incomplet (clone partiel ou « shallow ») : le résultat peut être faux.');

  // Identifiants courts, allongés en cas de collision.
  let length = SHORT_ID;
  while (new Set([...raw.keys()].map((o) => o.slice(0, length))).size < raw.size) length++;
  const short = (oid: string) => oid.slice(0, length);

  const commits: Commit[] = dateOrder(raw).map((c) => ({
    id: short(c.oid),
    subject: c.subject,
    parents: c.parents.filter((p) => raw.has(p)).map(short),
    tags: [],
  }));
  const byId = new Map(commits.map((c) => [c.id, c]));

  const branches: BranchRef[] = [];
  for (const r of resolved) {
    if (!raw.has(r.oid)) continue;
    if (r.kind === 'tag') byId.get(short(r.oid))!.tags.push(r.name);
    else branches.push({ name: r.name, tip: short(r.oid), remote: r.kind === 'remote' });
  }
  branches.sort((a, b) => Number(a.remote) - Number(b.remote) || a.name.localeCompare(b.name));

  if (!commits.length) warnings.push('Aucun commit trouvé dans ce dépôt.');
  const head = (await git.currentBranch(repo)) || undefined;
  return { commits, byId, branches, head, warnings };
}

/** Où en est la branche `branch` d'un dépôt : branche courante, retard ou avance sur `origin/<branch>`. */
export interface BranchState {
  current?: string;
  hasLocal: boolean;
  hasRemote: boolean;
  /** `origin/<branch>` a des commits que la branche locale n'a pas : un pull est nécessaire. */
  behind: boolean;
  /** La branche locale a des commits absents de `origin/<branch>`. */
  ahead: boolean;
}

export async function branchState(gitDir: DirEntry, branch: string): Promise<BranchState> {
  const repo = { fs: readOnlyFs(gitDir), gitdir: '/git', cache: {} };
  const resolve = (ref: string) => git.resolveRef({ ...repo, ref }).catch(() => undefined);
  const current = (await git.currentBranch({ ...repo, fullname: false }).catch(() => undefined)) || undefined;
  const local = await resolve(`refs/heads/${branch}`);
  const remote = await resolve(`refs/remotes/origin/${branch}`);
  const state: BranchState = { current, hasLocal: !!local, hasRemote: !!remote, behind: false, ahead: false };
  if (local && remote && local !== remote) {
    const isBehind = await git.isDescendent({ ...repo, oid: remote, ancestor: local, depth: -1 }).catch(() => false);
    const isAhead = await git.isDescendent({ ...repo, oid: local, ancestor: remote, depth: -1 }).catch(() => false);
    state.behind = isBehind || !isAhead;
    state.ahead = isAhead || !isBehind;
  }
  return state;
}
