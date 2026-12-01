/**
 * 多边面合法三角化（简化操作的前置步骤）。
 *
 * 输入必须是已通过 validateMesh 的网格：面环为平面简单多边形。
 * 采用耳切（ear clipping）在「延伸最小轴」的 2D 投影上进行：
 *  - 只使用原顶点，不新增/合并任何顶点；
 *  - 输出面环方向与原 Newell 法向一致（逐三角形点积核对，不一致则翻转）；
 *  - 三角化在「克隆网格」上完成，原网格及其 id 不被修改；
 *  - 每个新三角面记录其来源原面（faceSource / sourceFaces），供日志与误差归因。
 *
 * 退化（零面积、自交）多边形在简化前已被整网校验拒绝，本模块不做近似修复，
 * 仅在理论上「找不到耳」时抛出带面 id 的错误（合法简单多边形必存在耳）。
 */
import { EPS, Face, FId, Mesh, Vec3, addFace, cloneMesh, facePoints, newellNormal, dot } from './types';

export interface TriangulatedMesh {
  /** 纯三角网格：顶点集合与输入相同，面全部为三角形（新 id）。 */
  mesh: Mesh;
  /** 新三角面 id -> 来源原面 id。 */
  faceSource: Map<FId, FId>;
  /** 原面 id -> 拆出的三角面 id 列表（保持耳切顺序）。 */
  sourceFaces: Map<FId, FId[]>;
}

/** 三角化后的三角形总数（不构造网格时的快速计数）。 */
export function triangleCountOf(m: Mesh): number {
  let n = 0;
  for (const f of m.faces.values()) n += Math.max(f.loop.length - 2, 0);
  return n;
}

type P2 = [number, number];

function orient2D(a: P2, b: P2, c: P2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/** 点是否严格落在三角形内部（边上不算；容差 EPS，与 validate 的 2D 判定一致）。 */
function pointInsideTri(p: P2, a: P2, b: P2, c: P2, ccw: boolean): boolean {
  const o1 = orient2D(a, b, p);
  const o2 = orient2D(b, c, p);
  const o3 = orient2D(c, a, p);
  return ccw ? o1 > EPS && o2 > EPS && o3 > EPS : o1 < -EPS && o2 < -EPS && o3 < -EPS;
}

/**
 * 单个面环的耳切，返回三角形的「原环下标」三元组列表。
 * 输出顺序与原多边形 2D 绕向一致（由调用方统一翻到 3D 法向侧）。
 */
function earClip2D(pts: P2[], faceId: FId): [number, number, number][] {
  const n = pts.length;
  if (n === 3) return [[0, 1, 2]];
  // 有向面积符号：>0 为逆时针
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  const ccw = area2 > 0;
  const isConvex = (i: number, prev: number, next: number): boolean => {
    const o = orient2D(pts[prev], pts[i], pts[next]);
    return ccw ? o > EPS : o < -EPS;
  };

  const alive: number[] = [];
  for (let i = 0; i < n; i++) alive.push(i);
  const tris: [number, number, number][] = [];
  let guard = 0;
  while (alive.length > 3) {
    if (++guard > n * n) throw new Error(`面 ${faceId} 三角化失败：耳切超过保护步数（多边形可能退化或自交）`);
    let earIdx = -1;
    for (let k = 0; k < alive.length; k++) {
      const prev = alive[(k - 1 + alive.length) % alive.length];
      const cur = alive[k];
      const next = alive[(k + 1) % alive.length];
      if (!isConvex(cur, prev, next)) continue;
      const a = pts[prev], b = pts[cur], c = pts[next];
      let contains = false;
      for (const q of alive) {
        if (q === prev || q === cur || q === next) continue;
        if (pointInsideTri(pts[q], a, b, c, ccw)) { contains = true; break; }
      }
      if (!contains) { earIdx = k; break; }
    }
    if (earIdx < 0) {
      // 合法简单多边形理论上不会走到这里；兜底放宽（共线凸尖），交由整网校验暴露问题
      for (let k = 0; k < alive.length; k++) {
        const prev = alive[(k - 1 + alive.length) % alive.length];
        const cur = alive[k];
        const next = alive[(k + 1) % alive.length];
        const o = orient2D(pts[prev], pts[cur], pts[next]);
        if ((ccw && o > EPS) || (!ccw && o < -EPS)) { earIdx = k; break; }
      }
    }
    if (earIdx < 0) throw new Error(`面 ${faceId} 三角化失败：找不到耳顶点（多边形可能退化或自交）`);
    const k = earIdx;
    const prev = alive[(k - 1 + alive.length) % alive.length];
    const cur = alive[k];
    const next = alive[(k + 1) % alive.length];
    tris.push(ccw ? [prev, cur, next] : [prev, next, cur]);
    alive.splice(k, 1);
  }
  const [i0, i1, i2] = alive;
  tris.push(ccw ? [i0, i1, i2] : [i0, i2, i1]);
  return tris;
}

/**
 * 整网三角化：克隆后删除全部原面，按原面逐一生成三角形面。
 * 顶点集合完全不变；若结果出现反向三角形会被整体翻转修正。
 */
export function triangulateMesh(m: Mesh): TriangulatedMesh {
  const out = cloneMesh(m);
  const faceSource = new Map<FId, FId>();
  const sourceFaces = new Map<FId, FId[]>();
  const originalFaces: Face[] = [...m.faces.values()];

  // 先清空克隆体的面，保留顶点与 nextFid 计数器
  out.faces.clear();

  for (const f of originalFaces) {
    const pts3 = facePoints(m, f);
    const refN = newellNormal(pts3); // 原面 Newell 法向（未归一化，方向即朝向）
    const n3 = pts3.length;

    // 与 validate 相同的投影轴选择：丢掉延伸最小的轴
    let drop = 0;
    let bestLen = Infinity;
    for (let k = 0; k < 3; k++) {
      let mn = Infinity, mx = -Infinity;
      for (const p of pts3) { mn = Math.min(mn, p[k]); mx = Math.max(mx, p[k]); }
      if (mx - mn < bestLen) { bestLen = mx - mn; drop = k; }
    }
    const pts2: P2[] = pts3.map((p) =>
      drop === 0 ? [p[1], p[2]] : drop === 1 ? [p[0], p[2]] : [p[0], p[1]],
    );

    const triLoops = n3 === 3 ? [[0, 1, 2] as [number, number, number]] : earClip2D(pts2, f.id);
    const created: FId[] = [];
    for (const [ia, ib, ic] of triLoops) {
      let loop = [f.loop[ia], f.loop[ib], f.loop[ic]];
      // 朝向核对：三角形 3D Newell 法向必须与原面法向同侧
      const triPts: Vec3[] = loop.map((vid) => out.vertices.get(vid)!.p);
      if (dot(newellNormal(triPts), refN) < 0) loop = [loop[0], loop[2], loop[1]];
      const fid = addFace(out, loop);
      faceSource.set(fid, f.id);
      created.push(fid);
    }
    sourceFaces.set(f.id, created);
  }

  return { mesh: out, faceSource, sourceFaces };
}
