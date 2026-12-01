/**
 * IndexedDB 工程持久化：保存/加载/删除命名工程（网格快照 + 选择）。
 */
import { Mesh, deserializeMesh, serializeMesh } from '../mesh/types';
import { Selection } from '../mesh/history';

export interface ProjectRecord {
  id?: number;
  name: string;
  updatedAt: number;
  mesh: ReturnType<typeof serializeMesh>;
  selection: Selection;
}

const DB_NAME = 'mesh-workbench';
const STORE = 'projects';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveProject(rec: ProjectRecord): Promise<number> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    const req = tx.objectStore(STORE).put(rec);
    req.onsuccess = () => resolve(req.result as number);
    req.onerror = () => reject(req.error);
  });
}

export async function listProjects(): Promise<ProjectRecord[]> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
    req.onsuccess = () => resolve((req.result as ProjectRecord[]).sort((a, b) => b.updatedAt - a.updatedAt));
    req.onerror = () => reject(req.error);
  });
}

export async function deleteProject(id: number): Promise<void> {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readwrite').objectStore(STORE).delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export function recordToMesh(rec: ProjectRecord): { mesh: Mesh; selection: Selection } {
  return { mesh: deserializeMesh(rec.mesh), selection: { vertices: [...rec.selection.vertices], faces: [...rec.selection.faces] } };
}
