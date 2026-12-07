/**
 * Lecture d'un dossier local depuis le navigateur, en lecture seule et sans back.
 * Deux sources possibles : l'API File System Access (Chrome, Edge) qui lit à la demande,
 * ou un `<input webkitdirectory>` (Firefox, Safari) qui liste tous les fichiers d'un coup.
 */
export interface FileEntry {
  kind: 'file';
  file(): Promise<File>;
}

export interface DirEntry {
  kind: 'dir';
  name: string;
  entries(): Promise<Map<string, Entry>>;
}

export type Entry = FileEntry | DirEntry;

export function fromHandle(handle: FileSystemDirectoryHandle): DirEntry {
  let cache: Promise<Map<string, Entry>> | undefined;
  const read = async () => {
    const map = new Map<string, Entry>();
    // `entries()` n'est pas encore décrit dans les types DOM de TypeScript.
    const iterable = handle as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> };
    for await (const [name, child] of iterable.entries()) {
      map.set(
        name,
        child.kind === 'directory'
          ? fromHandle(child as FileSystemDirectoryHandle)
          : { kind: 'file', file: () => (child as FileSystemFileHandle).getFile() },
      );
    }
    return map;
  };
  return { kind: 'dir', name: handle.name, entries: () => (cache ??= read()) };
}

interface MemoryDir extends DirEntry {
  children: Map<string, Entry>;
}

function memoryDir(name: string): MemoryDir {
  const children = new Map<string, Entry>();
  return { kind: 'dir', name, children, entries: async () => children };
}

export function fromFileList(files: Iterable<File>): DirEntry | undefined {
  let root: MemoryDir | undefined;
  for (const file of files) {
    const [top, ...parts] = file.webkitRelativePath.split('/');
    const fileName = parts.pop();
    if (!fileName) continue;
    let dir = (root ??= memoryDir(top));
    for (const part of parts) {
      let next = dir.children.get(part) as MemoryDir | undefined;
      if (!next) dir.children.set(part, (next = memoryDir(part)));
      dir = next;
    }
    dir.children.set(fileName, { kind: 'file', file: async () => file });
  }
  return root;
}

export interface Repository {
  /** Chemin relatif au dossier choisi. */
  path: string;
  /** Le même chemin utilisable depuis ce dossier (`.` s'il est lui-même le projet). */
  dir: string;
  /** Dossier `.git` ; absent quand `.git` est un simple fichier (worktree, sous-module). */
  gitDir?: DirEntry;
}

const MAX_DEPTH = 3;
const SKIPPED = new Set(['node_modules', 'dist', 'build', 'target', 'vendor']);

/** Cherche les projets git sous `root` (on ne descend pas à l'intérieur d'un projet trouvé). */
export async function findRepositories(root: DirEntry): Promise<Repository[]> {
  const found: Repository[] = [];
  const visit = async (dir: DirEntry, path: string, depth: number) => {
    const entries = await dir.entries();
    const git = entries.get('.git');
    if (git) {
      found.push({ path: path || dir.name, dir: path || '.', gitDir: git.kind === 'dir' ? git : undefined });
      return;
    }
    if (depth >= MAX_DEPTH) return;
    for (const [name, child] of entries) {
      if (child.kind !== 'dir' || name.startsWith('.') || SKIPPED.has(name)) continue;
      await visit(child, path ? `${path}/${name}` : name, depth + 1);
    }
  };
  await visit(root, '', 0);
  return found.sort((a, b) => a.path.localeCompare(b.path));
}
