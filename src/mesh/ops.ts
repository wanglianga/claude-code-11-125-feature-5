/**
 * 建模操作：移动顶点、沿法向挤出连通共面选区。
 *
 * 所有操作都在「候选网格」上执行：先 clone，再修改，整网校验通过才提交；
 * 失败时返回带定位信息的问题列表，调用方保持旧模型不变。
 *
 * 邻接关系采用「每次操作从面环重建」策略：buildEdgeMap 在每次校验/挤出时
 * 重新遍历全部面环建边，实际工作量（建边数、边界边数、侧壁数等）写入 OpLog，
 * 在 UI 日志面板可见。
 */
import {
  AREA_EPS,
  EPS,
  Face,
  Mesh,
  Vec3,
  add,
  addFace,
  addVertex,
  cloneMesh,
  centroid,
  dot,
  facePoints,
  len,
  newellNormal,
  norm,
  scale,
} from './types';
import { Issue, adjacencyStats, buildEdgeMap, edgeKey, validateMesh } from './validate';

export interface OpLog {
  /** 本次操作重建邻接时建立的边数。 */
  edgesRebuilt: number;
  boundaryEdges: number;
  sharedEdges: number;
  detail: string;
}

export type OpResult =
  | { ok: true; mesh: Mesh; log: OpLog; newSelection: { vertices: number[]; faces: number[] } }
  | { ok: false; issues: Issue[]; log?: OpLog };

function mkLog(m: Mesh, detail: string): OpLog {
  const stats = adjacencyStats(buildEdgeMap(m));
  return { edgesRebuilt: stats.edgeCount, boundaryEdges: stats.boundaryEdgeCount, sharedEdges: stats.sharedEdgeCount, detail };
}

// ---------- 移动顶点 ----------

export function moveVertex(mesh: Mesh, vid: number, target: Vec3): OpResult {
  const v = mesh.vertices.get(vid);
  if (!v) {
    return { ok: false, issues: [{ code: 'DANGLING_VERTEX_REF', vertexId: vid, message: `顶点 ${vid} 不存在` }] };
  }
  if (!target.every(Number.isFinite)) {
    return { ok: false, issues: [{ code: 'NON_FINITE_COORD', vertexId: vid, message: `目标坐标 (${target}) 含非有限数` }] };
  }
  const cand = cloneMesh(mesh);
  cand.vertices.get(vid)!.p = [target[0], target[1], target[2]];
  const issues = validateMesh(cand);
  const log = mkLog(cand, `移动顶点 ${vid} → (${target.map((x) => +x.toFixed(6)).join(', ')})`);
  if (issues.length > 0) return { ok: false, issues, log };
  return { ok: true, mesh: cand, log, newSelection: { vertices: [vid], faces: [] } };
}

// ---------- 挤出 ----------

export interface ExtrudeInput {
  faceIds: number[];
  /** 用户给定的法向距离，非零；方向取选区平均法向，d<0 表示反方向。 */
  distance: number;
}

/** 选区校验：非空、连通、共面、朝向一致。返回单位法向或问题列表。 */
export function checkExtrudeSelection(mesh: Mesh, faceIds: number[]): { ok: true; normal: Vec3 } | { ok: false; issues: Issue[] } {
  const issues: Issue[] = [];
  if (faceIds.length === 0) {
    issues.push({ code: 'LOOP_TOO_SHORT', message: '挤出选区为空：请先选择至少一个面' });
    return { ok: false, issues };
  }
  const sel = new Set<number>();
  for (const fid of faceIds) {
    if (!mesh.faces.has(fid)) issues.push({ code: 'DANGLING_VERTEX_REF', faceId: fid, message: `面 ${fid} 不存在` });
    else sel.add(fid);
  }
  if (issues.length > 0) return { ok: false, issues };

  // 连通性：经「选区内部共享边」BFS
  const edges = buildEdgeMap(mesh);
  const adj = new Map<number, number[]>();
  for (const e of edges.values()) {
    const inSel = e.uses.filter((u) => sel.has(u.faceId)).map((u) => u.faceId);
    if (inSel.length === 2) {
      (adj.get(inSel[0]) ?? adj.set(inSel[0], []).get(inSel[0])!).push(inSel[1]);
      (adj.get(inSel[1]) ?? adj.set(inSel[1], []).get(inSel[1])!).push(inSel[0]);
    }
  }
  const seenF = new Set<number>([faceIds[0]]);
  const queue = [faceIds[0]];
  while (queue.length) {
    const cur = queue.pop()!;
    for (const nb of adj.get(cur) ?? []) {
      if (!seenF.has(nb)) { seenF.add(nb); queue.push(nb); }
    }
  }
  const disconnected = faceIds.filter((f) => !seenF.has(f));
  if (disconnected.length > 0) {
    issues.push({ code: 'VERTEX_LINK_SPLIT', faceId: disconnected[0], message: `挤出选区不连通：面 ${disconnected.join(', ')} 与面 ${faceIds[0]} 之间没有共享边路径` });
    return { ok: false, issues };
  }

  // 共面 + 朝向一致：以第一个面为参考
  const ref = mesh.faces.get(faceIds[0])!;
  const refPts = facePoints(mesh, ref);
  const n0 = norm(newellNormal(refPts));
  const c0 = centroid(refPts);
  for (const fid of faceIds) {
    const f = mesh.faces.get(fid)!;
    const pts = facePoints(mesh, f);
    const ni = norm(newellNormal(pts));
    if (dot(ni, n0) < 0) {
      issues.push({ code: 'NON_PLANAR', faceId: fid, message: `面 ${fid} 朝向与参考面 ${faceIds[0]} 相反，选区朝向不一致` });
      continue;
    }
    const dn = len([ni[0] - n0[0], ni[1] - n0[1], ni[2] - n0[2]]);
    if (dn > EPS) {
      issues.push({ code: 'NON_PLANAR', faceId: fid, message: `面 ${fid} 法向与参考面 ${faceIds[0]} 偏差 ${dn.toExponential(3)}，选区不共面` });
      continue;
    }
    const ci = centroid(pts);
    const off = Math.abs(dot([ci[0] - c0[0], ci[1] - c0[1], ci[2] - c0[2]], n0));
    if (off > EPS) {
      issues.push({ code: 'NON_PLANAR', faceId: fid, message: `面 ${fid} 与参考面 ${faceIds[0]} 的平面偏移 ${off.toExponential(3)}（容差 ${EPS}），选区不共面` });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, normal: n0 };
}

/**
 * 沿选区法向挤出：
 *  - 选区内部共享边不生成任何新面（保留内部共享关系，无隔墙）；
 *  - 选区面整体平移 d·n 成为新顶面（内部独占顶点直接移动，边界顶点复制）；
 *  - 只在选区外轮廓与孔洞边界（= 只属于一个选区面的边）补侧壁；
 *  - 侧壁取有向边界边 (a→b) 生成四边形 (a, b, b', a')，法向朝外，d<0 时自动翻转。
 */
export function extrudeFaces(mesh: Mesh, input: ExtrudeInput): OpResult {
  const { faceIds, distance } = input;
  if (!Number.isFinite(distance) || Math.abs(distance) < AREA_EPS) {
    return { ok: false, issues: [{ code: 'ZERO_AREA', message: `挤出位移必须为非零有限数（收到 ${distance}）` }] };
  }
  const chk = checkExtrudeSelection(mesh, faceIds);
  if (!chk.ok) return { ok: false, issues: chk.issues };
  const n = chk.normal;
  const d = scale(n, distance);
  const sel = new Set(faceIds);

  const cand = cloneMesh(mesh);

  // 选区边界有向边：只属于一个选区面的边（外轮廓 + 孔洞边界）
  const edges = buildEdgeMap(cand);
  const boundaryDir: { from: number; to: number }[] = [];
  for (const e of edges.values()) {
    const inSel = e.uses.filter((u) => sel.has(u.faceId));
    if (inSel.length === 1) boundaryDir.push({ from: inSel[0].from, to: inSel[0].to });
  }

  // 顶点分类：被非选区面引用的顶点需要复制（边界顶点），否则直接平移（内部顶点）
  const usedByOutside = new Set<number>();
  for (const f of cand.faces.values()) {
    if (sel.has(f.id)) continue;
    for (const vid of f.loop) usedByOutside.add(vid);
  }
  const regionVerts = new Set<number>();
  for (const fid of sel) for (const vid of cand.faces.get(fid)!.loop) regionVerts.add(vid);

  const top = new Map<number, number>();
  let movedInterior = 0, duplicated = 0;
  for (const vid of regionVerts) {
    const p = cand.vertices.get(vid)!.p;
    if (usedByOutside.has(vid)) {
      top.set(vid, addVertex(cand, add(p, d)));
      duplicated++;
    } else {
      cand.vertices.get(vid)!.p = add(p, d);
      top.set(vid, vid);
      movedInterior++;
    }
  }

  // 顶面替换：选区面环改写为抬升后的顶点（环方向不变）
  for (const fid of sel) {
    const f = cand.faces.get(fid)!;
    f.loop = f.loop.map((vid) => top.get(vid)!);
  }

  // 侧壁：每条边界有向边 (a→b) 生成 (a, b, b', a')
  const wallIds: number[] = [];
  for (const e of boundaryDir) {
    wallIds.push(addFace(cand, [e.from, e.to, top.get(e.to)!, top.get(e.from)!]));
  }

  const issues = validateMesh(cand);
  const log = mkLog(
    cand,
    `挤出 ${faceIds.length} 面，位移 ${distance}·(${n.map((x) => +x.toFixed(4)).join(',')})：` +
      `边界边 ${boundaryDir.length} 条→侧壁 ${wallIds.length} 面；复制边界顶点 ${duplicated} 个，平移内部顶点 ${movedInterior} 个；选区内部共享边不生成侧壁`,
  );
  if (issues.length > 0) return { ok: false, issues, log };
  return { ok: true, mesh: cand, log, newSelection: { vertices: [], faces: [...sel] } };
}

// ---------- 导入 / 模板替换整体网格时的统一校验入口 ----------

export function commitIfValid(cand: Mesh, detail: string): OpResult {
  const issues = validateMesh(cand);
  const log = mkLog(cand, detail);
  if (issues.length > 0) return { ok: false, issues, log };
  return { ok: true, mesh: cand, log, newSelection: { vertices: [], faces: [] } };
}

export { edgeKey };
export type { Face, Vec3 };
