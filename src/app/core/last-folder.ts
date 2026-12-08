/**
 * Mémorise le dernier dossier choisi (Chrome, Edge). Un accès à un dossier ne peut être conservé
 * que dans IndexedDB ; le navigateur peut redemander l'autorisation de lecture.
 */
const NAME = 'release-orchestrator';
const STORE = 'folders';

function run<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const request = action(db.transaction(STORE, mode).objectStore(STORE));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.transaction!.oncomplete = () => db.close();
    };
  });
}

export const saveLastFolder = (handle: FileSystemDirectoryHandle) =>
  run('readwrite', (store) => store.put(handle, 'last')).catch(() => undefined);

export const loadLastFolder = (): Promise<FileSystemDirectoryHandle | undefined> =>
  run('readonly', (store) => store.get('last')).catch(() => undefined);
