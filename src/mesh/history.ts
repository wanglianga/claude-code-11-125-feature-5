/**
 * 撤销/重做历史：每次成功操作前压入「网格 + 选择」快照，撤销恢复拓扑与选择。
 */
import { Mesh, deserializeMesh, serializeMesh } from './types';

export interface Selection {
  vertices: number[];
  faces: number[];
}

export interface Snapshot {
  mesh: ReturnType<typeof serializeMesh>;
  selection: Selection;
  label: string;
}

export class History {
  private undoStack: Snapshot[] = [];
  private redoStack: Snapshot[] = [];
  constructor(private limit = 100) {}

  push(mesh: Mesh, selection: Selection, label: string): void {
    this.undoStack.push({ mesh: serializeMesh(mesh), selection: { vertices: [...selection.vertices], faces: [...selection.faces] }, label });
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack = [];
  }

  canUndo(): boolean { return this.undoStack.length > 0; }
  canRedo(): boolean { return this.redoStack.length > 0; }

  undo(current: Snapshot): Snapshot | null {
    const s = this.undoStack.pop();
    if (!s) return null;
    this.redoStack.push(current);
    return s;
  }

  redo(current: Snapshot): Snapshot | null {
    const s = this.redoStack.pop();
    if (!s) return null;
    this.undoStack.push(current);
    return s;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
  }
}

export function snapshotOf(mesh: Mesh, selection: Selection, label: string): Snapshot {
  return { mesh: serializeMesh(mesh), selection: { vertices: [...selection.vertices], faces: [...selection.faces] }, label };
}

export function restoreSnapshot(s: Snapshot): { mesh: Mesh; selection: Selection } {
  return { mesh: deserializeMesh(s.mesh), selection: { vertices: [...s.selection.vertices], faces: [...s.selection.faces] } };
}
