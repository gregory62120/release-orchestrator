import { Buffer } from 'buffer';
import git from 'isomorphic-git';
import type { PickTarget } from './cherry-plan';
import { merge } from './pom';

(globalThis as { Buffer?: unknown }).Buffer ??= Buffer;

export interface Committer {
  name: string;
  email: string;
}

export interface PickResult {
  path: string;
  dir: string;
  branch: string;
  applied: number;
  /** Position de la branche avant écriture, pour pouvoir revenir en arrière. */
  previous?: string;
  problems: string[];
  /** Conflits de version de pom résolus automatiquement, à relire. */
  resolved: string[];
}

const fail = (code: string, path: string) => Object.assign(new Error(`${code}: ${path}`), { code });

/** `.git` est monté sur `/git`. */
const split = (path: string) => path.split('/').filter((p) => p && p !== '.').slice(1);

/**
 * Accès au dossier `.git`, sans cache. L'écriture est limitée aux objets git et à la branche cible :
 * fichiers de travail, index et HEAD ne peuvent pas être modifiés.
 * `head` fait croire à isomorphic-git que HEAD est sur le commit en cours de construction.
 */
function gitFs(gitDir: FileSystemDirectoryHandle, branch: string, head: () => string) {
  const ref = `/git/refs/heads/${branch}`;
  const writable = (path: string) => path.startsWith('/git/objects/') || path === ref;

  const directory = async (parts: string[], path: string) => {
    let dir = gitDir;
    for (const part of parts) {
      dir = await dir.getDirectoryHandle(part).catch(() => {
        throw fail('ENOENT', path);
      });
    }
    return dir;
  };

  const find = async (path: string): Promise<FileSystemHandle> => {
    const parts = split(path);
    const name = parts.pop();
    if (!name) return gitDir;
    const dir = await directory(parts, path);
    try {
      return await dir.getFileHandle(name);
    } catch {
      return await dir.getDirectoryHandle(name).catch(() => {
        throw fail('ENOENT', path);
      });
    }
  };

  const stat = async (path: string) => {
    const handle = await find(path);
    const file = handle.kind === 'file' ? await (handle as FileSystemFileHandle).getFile() : undefined;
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

  const refuse = async (path: string): Promise<never> => {
    throw fail('EROFS', path);
  };

  return {
    promises: {
      async readFile(path: string, options?: string | { encoding?: string }) {
        const encoding = typeof options === 'string' ? options : options?.encoding;
        const virtual = path === '/git/HEAD' ? `${head()}\n` : undefined;
        if (virtual) return encoding ? virtual : Buffer.from(virtual);
        const handle = await find(path);
        if (handle.kind !== 'file') throw fail('EISDIR', path);
        const file = await (handle as FileSystemFileHandle).getFile();
        return encoding ? file.text() : Buffer.from(await file.arrayBuffer());
      },
      async writeFile(path: string, data: string | Uint8Array) {
        if (!writable(path)) return refuse(path);
        const parts = split(path);
        const name = parts.pop()!;
        const dir = await directory(parts, path);
        const stream = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await stream.write(data as FileSystemWriteChunkType);
        await stream.close();
      },
      async mkdir(path: string) {
        if (!path.startsWith('/git/objects') && !ref.startsWith(`${path}/`)) return refuse(path);
        const parts = split(path);
        const name = parts.pop()!;
        await (await directory(parts, path)).getDirectoryHandle(name, { create: true });
      },
      async readdir(path: string) {
        const handle = await find(path);
        if (handle.kind !== 'directory') throw fail('ENOTDIR', path);
        const names: string[] = [];
        const iterable = handle as unknown as { keys(): AsyncIterable<string> };
        for await (const name of iterable.keys()) names.push(name);
        return names;
      },
      stat,
      lstat: stat,
      readlink: refuse,
      symlink: refuse,
      rmdir: refuse,
      unlink: refuse,
    },
  };
}

type Fs = ReturnType<typeof gitFs>;

const read = (fs: Fs, path: string) =>
  fs.promises.readFile(path, 'utf8').then(
    (text) => (text as string).trim(),
    () => '',
  );

/** Vrai si la branche est ouverte (dépôt principal, worktree ou rebase en cours). */
async function isCheckedOut(gitDir: FileSystemDirectoryHandle, branch: string) {
  // HEAD réel : on n'utilise pas la substitution ici.
  const real = await (await (await gitDir.getFileHandle('HEAD')).getFile()).text();
  const fs = gitFs(gitDir, branch, () => '');
  const worktrees = await fs.promises.readdir('/git/worktrees').catch(() => [] as string[]);
  const ref = `refs/heads/${branch}`;
  const states = [
    real.trim(),
    ...(await Promise.all(worktrees.map((w) => read(fs, `/git/worktrees/${w}/HEAD`)))),
  ];
  const rebasing = await Promise.all(
    ['', ...worktrees.map((w) => `worktrees/${w}/`)].flatMap((base) =>
      ['rebase-merge', 'rebase-apply'].map((d) => read(fs, `/git/${base}${d}/head-name`)),
    ),
  );
  return states.includes(`ref: ${ref}`) || rebasing.includes(ref);
}

async function repositoryDir(root: FileSystemDirectoryHandle, dir: string) {
  let handle = root;
  for (const part of dir.split('/').filter((p) => p !== '.')) handle = await handle.getDirectoryHandle(part);
  return handle.getDirectoryHandle('.git');
}

/**
 * Applique les cherry-picks d'une branche. Les commits sont d'abord créés comme simples objets,
 * puis la branche est avancée une seule fois à la fin.
 */
async function applyTarget(
  root: FileSystemDirectoryHandle,
  target: PickTarget,
  committer: Committer,
): Promise<PickResult> {
  const { path, dir, branch } = target;
  const result: PickResult = { path, dir, branch, applied: 0, problems: [], resolved: [] };
  const gitDir = await repositoryDir(root, target.dir);

  if (await isCheckedOut(gitDir, branch)) {
    result.problems.push(
      'La branche est ouverte dans le dépôt : changez de branche (git switch) ou utilisez le script.',
    );
    return result;
  }

  let tip = '';
  const repo = { fs: gitFs(gitDir, branch, () => tip), gitdir: '/git', cache: {} };
  const ref = `refs/heads/${branch}`;
  const start = await git.resolveRef({ ...repo, ref }).catch(() => '');
  if (!start) {
    result.problems.push('Pas de branche locale de ce nom.');
    return result;
  }
  tip = start;

  for (const { id, subject, takeVersion } of target.commits) {
    try {
      const oid = await git.expandOid({ ...repo, oid: id });
      const kept: string[] = [];
      const picked = await git.cherryPick({
        ...repo,
        oid,
        committer,
        noUpdateBranch: true,
        mergeDriver: ({ contents: [base, ours, theirs], path: file }) => {
          const merged = merge(file, base, ours, theirs, takeVersion ? 'commit' : 'target');
          kept.push(...merged.kept);
          return { cleanMerge: !merged.conflict, mergedText: merged.text };
        },
      });
      const { commit } = await git.readCommit({ ...repo, oid: picked });
      if (commit.tree === (await git.readCommit({ ...repo, oid: tip })).commit.tree) {
        result.problems.push(
          kept.length
            ? `${id} ${subject} : ne change que la version du pom, la cible garde la sienne. Rien n'a été appliqué.`
            : `${id} ${subject} : vide, les changements sont déjà présents.`,
        );
        continue;
      }
      // Même mention que `git cherry-pick -x`.
      const message = `${commit.message.trimEnd()}\n\n(cherry picked from commit ${oid})\n`;
      delete commit.gpgsig;
      tip = await git.writeCommit({ ...repo, commit: { ...commit, message } });
      result.applied++;
      result.resolved.push(...kept.map((k) => `${id} pom.xml : ${k}`));
    } catch (e) {
      const conflict = (e as { code?: string }).code === 'MergeConflictError';
      result.problems.push(`${id} ${subject} : ${conflict ? 'conflit, à faire à la main' : (e as Error).message}`);
    }
  }

  if (tip !== start) {
    // La branche a pu bouger entre-temps (commit fait dans un terminal).
    if ((await git.resolveRef({ ...repo, ref })) !== start || (await isCheckedOut(gitDir, branch))) {
      result.applied = 0;
      result.resolved = [];
      result.problems.push('La branche a changé pendant le traitement : rien n’a été écrit.');
      return result;
    }
    await git.writeRef({ ...repo, ref, value: tip, force: true });
    result.previous = start.slice(0, 10);
  }
  return result;
}

export async function applyPicks(
  root: FileSystemDirectoryHandle,
  targets: PickTarget[],
  committer: Committer,
): Promise<PickResult[]> {
  const results: PickResult[] = [];
  for (const target of targets) {
    try {
      results.push(await applyTarget(root, target, committer));
    } catch (e) {
      results.push({ path: target.path, dir: target.dir, branch: target.branch, applied: 0, problems: [(e as Error).message], resolved: [] });
    }
  }
  return results;
}
