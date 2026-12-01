/**
 * OBJ 导入导出。
 *
 * OBJ 不含应用身份：导出只写 `v` 坐标与 `f` 面环（1 基索引）；
 * 导入时重新分配全部顶点/面 id，核对坐标（有限数）与面邻接（整网校验），
 * 非法面、三面共边、非平面四边面等都给出带行号的可定位原因。
 * 不做任何近似合并：坐标完全按文件原样读入。
 */
import { Mesh, Vec3, addFace, addVertex, createMesh, serializeMesh } from './types';
import { Issue, validateMesh } from './validate';

export function exportOBJ(m: Mesh, name = 'model'): string {
  const lines: string[] = [
    '# mesh-workbench OBJ export',
    `o ${name}`,
  ];
  const index = new Map<number, number>();
  let i = 1;
  for (const [id, v] of m.vertices) {
    index.set(id, i++);
    lines.push(`v ${fmt(v.p[0])} ${fmt(v.p[1])} ${fmt(v.p[2])}`);
  }
  for (const f of m.faces.values()) {
    lines.push(`f ${f.loop.map((vid) => index.get(vid)!).join(' ')}`);
  }
  return lines.join('\n') + '\n';
}

const fmt = (x: number): string => {
  // 保留 12 位有效数字，往返重读坐标误差远小于 1e-6 容差
  const s = Number(x.toPrecision(12));
  return String(s);
};

export type ImportResult =
  | { ok: true; mesh: Mesh; warnings: string[] }
  | { ok: false; issues: Issue[] };

export function importOBJ(text: string): ImportResult {
  const m = createMesh();
  const issues: Issue[] = [];
  const warnings: string[] = [];
  /** 面 id -> 源文件行号，用于把校验问题映射回行号。 */
  const faceLine = new Map<number, number>();
  /** OBJ 1 基索引 -> 内部顶点 id */
  const objToVid = new Map<number, number>();

  const lines = text.split(/\r?\n/);
  for (let ln = 0; ln < lines.length; ln++) {
    const lineNo = ln + 1;
    const raw = lines[ln].trim();
    if (raw === '' || raw.startsWith('#')) continue;
    const parts = raw.split(/\s+/);
    const kw = parts[0];
    if (kw === 'v') {
      if (parts.length < 4) {
        issues.push({ code: 'NON_FINITE_COORD', message: `第 ${lineNo} 行：v 需要 3 个坐标（"${raw}"）` });
        continue;
      }
      const coords = parts.slice(1, 4).map(Number);
      if (!coords.every(Number.isFinite)) {
        issues.push({ code: 'NON_FINITE_COORD', message: `第 ${lineNo} 行：坐标含非数值（"${raw}"）` });
        continue;
      }
      const id = addVertex(m, coords as Vec3);
      objToVid.set(objToVid.size + 1, id);
    } else if (kw === 'f') {
      if (parts.length < 4) {
        issues.push({ code: 'LOOP_TOO_SHORT', message: `第 ${lineNo} 行：面环少于 3 个顶点（"${raw}"）` });
        continue;
      }
      const loop: number[] = [];
      let bad = false;
      for (const tok of parts.slice(1)) {
        const idxStr = tok.split('/')[0];
        const idx = Number(idxStr);
        if (!Number.isInteger(idx) || idx === 0) {
          issues.push({ code: 'DANGLING_VERTEX_REF', message: `第 ${lineNo} 行：非法顶点索引 "${tok}"` });
          bad = true;
          break;
        }
        const nV = objToVid.size;
        const pos = idx > 0 ? idx : nV + idx + 1; // 支持负索引（相对当前顶点数）
        const vid = objToVid.get(pos);
        if (vid === undefined) {
          issues.push({ code: 'DANGLING_VERTEX_REF', message: `第 ${lineNo} 行：顶点索引 ${idx} 超出范围（当前 ${nV} 个顶点）` });
          bad = true;
          break;
        }
        loop.push(vid);
      }
      if (bad) continue;
      const dup = loop.find((v, i) => loop.indexOf(v) !== i);
      if (dup !== undefined) {
        issues.push({ code: 'LOOP_REPEAT_VERTEX', message: `第 ${lineNo} 行：面环中顶点索引重复（对应内部顶点 ${dup}）` });
        continue;
      }
      const fid = addFace(m, loop);
      faceLine.set(fid, lineNo);
    } else {
      // o/g/s/vt/vn/usemtl/mtllib 等一律忽略，仅记录一次
      if (!warnings.some((w) => w.endsWith(`(${kw})`))) warnings.push(`已忽略不支持的 OBJ 指令 (${kw})`);
    }
  }

  if (m.vertices.size === 0 && issues.length === 0) {
    issues.push({ code: 'LOOP_TOO_SHORT', message: '文件中没有 v 顶点数据' });
  }
  if (m.faces.size === 0 && issues.length === 0) {
    issues.push({ code: 'LOOP_TOO_SHORT', message: '文件中没有 f 面数据' });
  }
  if (issues.length > 0) return { ok: false, issues };

  // 整网校验：平面性/自交/面积/边流形/顶点扇区，问题映射回行号
  const meshIssues = validateMesh(m).map((is) => {
    let msg = is.message;
    if (is.faceId !== undefined) {
      const ln = faceLine.get(is.faceId);
      if (ln !== undefined) msg = `第 ${ln} 行：${msg}`;
    } else {
      // 边/顶点类问题：找出涉及的面，附上它们的源行号
      const related: number[] = [];
      if (is.edge !== undefined) {
        const [a, b] = is.edge;
        for (const f of m.faces.values()) {
          for (let i = 0; i < f.loop.length; i++) {
            const x = f.loop[i], y = f.loop[(i + 1) % f.loop.length];
            if ((x === a && y === b) || (x === b && y === a)) {
              const ln = faceLine.get(f.id);
              if (ln !== undefined) related.push(ln);
              break;
            }
          }
        }
      } else if (is.vertexId !== undefined) {
        for (const f of m.faces.values()) {
          if (f.loop.includes(is.vertexId)) {
            const ln = faceLine.get(f.id);
            if (ln !== undefined) related.push(ln);
          }
        }
      }
      if (related.length > 0) msg = `${msg}（涉及面来自第 ${[...new Set(related)].sort((x, y) => x - y).join('、')} 行）`;
    }
    return { ...is, message: msg };
  });
  if (meshIssues.length > 0) return { ok: false, issues: meshIssues };

  return { ok: true, mesh: m, warnings };
}

/** 序列化快照（供 IndexedDB 保存 / 撤销历史）。 */
export function snapshotMesh(m: Mesh): string {
  return JSON.stringify(serializeMesh(m));
}
