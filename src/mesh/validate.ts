/**
 * 网格校验：平面性、自交、面积、边流形（<=2 面且方向相反）、顶点扇区连通。
 * 所有问题都带定位信息（面 id / 顶点 id / 边），供 UI 与导入器报告。
 */
import {
  AREA_EPS,
  EPS,
  Face,
  Mesh,
  centroid,
  dist,
  dot,
  facePoints,
  len,
  newellNormal,
  norm,
} from './types';

export type IssueCode =
  | 'DANGLING_VERTEX_REF'
  | 'LOOP_TOO_SHORT'
  | 'LOOP_REPEAT_VERTEX'
  | 'NON_FINITE_COORD'
  | 'ZERO_AREA'
  | 'NON_PLANAR'
  | 'SELF_INTERSECT'
  | 'EDGE_MULTI_FACE'
  | 'EDGE_SAME_DIR'
  | 'VERTEX_LINK_SPLIT';

export interface Issue {
  code: IssueCode;
  message: string;
  faceId?: number;
  vertexId?: number;
  edge?: [number, number];
}

/** 无向边 key（小 id 在前）。 */
export const edgeKey = (a: number, b: number): string => (a < b ? `${a}_${b}` : `${b}_${a}`);

export interface EdgeUse {
  a: number;
  b: number;
  /** 引用该无向边的（面 id, 该面中边的有向方向 a->b 是否为 key 方向）。 */
  uses: { faceId: number; from: number; to: number }[];
}

/** 从面环重建全部无向边邻接（每次操作都重新建立，计数用于工作日志）。 */
export function buildEdgeMap(m: Mesh): Map<string, EdgeUse> {
  const edges = new Map<string, EdgeUse>();
  for (const f of m.faces.values()) {
    const n = f.loop.length;
    for (let i = 0; i < n; i++) {
      const from = f.loop[i];
      const to = f.loop[(i + 1) % n];
      const key = edgeKey(from, to);
      let e = edges.get(key);
      if (!e) {
        e = { a: Math.min(from, to), b: Math.max(from, to), uses: [] };
        edges.set(key, e);
      }
      e.uses.push({ faceId: f.id, from, to });
    }
  }
  return edges;
}

export interface AdjacencyStats {
  edgeCount: number;
  boundaryEdgeCount: number;
  sharedEdgeCount: number;
}

export function adjacencyStats(edges: Map<string, EdgeUse>): AdjacencyStats {
  let boundary = 0, shared = 0;
  for (const e of edges.values()) {
    if (e.uses.length === 1) boundary++;
    else if (e.uses.length === 2) shared++;
  }
  return { edgeCount: edges.size, boundaryEdgeCount: boundary, sharedEdgeCount: shared };
}

// ---------- 单个面的几何校验 ----------

type P2 = [number, number];

function orient2D(a: P2, b: P2, c: P2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function onSegment(a: P2, b: P2, p: P2): boolean {
  return (
    Math.min(a[0], b[0]) - EPS <= p[0] && p[0] <= Math.max(a[0], b[0]) + EPS &&
    Math.min(a[1], b[1]) - EPS <= p[1] && p[1] <= Math.max(a[1], b[1]) + EPS
  );
}

/** 2D 线段相交（含共线接触），容差 EPS。 */
function segmentsIntersect(p1: P2, p2: P2, p3: P2, p4: P2): boolean {
  const d1 = orient2D(p3, p4, p1);
  const d2 = orient2D(p3, p4, p2);
  const d3 = orient2D(p1, p2, p3);
  const d4 = orient2D(p1, p2, p4);
  if (((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) &&
      ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS))) {
    return true;
  }
  if (Math.abs(d1) <= EPS && onSegment(p3, p4, p1)) return true;
  if (Math.abs(d2) <= EPS && onSegment(p3, p4, p2)) return true;
  if (Math.abs(d3) <= EPS && onSegment(p1, p2, p3)) return true;
  if (Math.abs(d4) <= EPS && onSegment(p1, p2, p4)) return true;
  return false;
}

export function validateFace(m: Mesh, f: Face): Issue[] {
  const issues: Issue[] = [];
  const n = f.loop.length;
  if (n < 3) {
    issues.push({ code: 'LOOP_TOO_SHORT', faceId: f.id, message: `面 ${f.id}：环只有 ${n} 个顶点（至少 3 个）` });
    return issues;
  }
  const seen = new Set<number>();
  for (const id of f.loop) {
    if (seen.has(id)) {
      issues.push({ code: 'LOOP_REPEAT_VERTEX', faceId: f.id, vertexId: id, message: `面 ${f.id}：顶点 ${id} 在环中重复出现` });
    }
    seen.add(id);
    if (!m.vertices.has(id)) {
      issues.push({ code: 'DANGLING_VERTEX_REF', faceId: f.id, vertexId: id, message: `面 ${f.id}：引用了不存在的顶点 ${id}` });
    }
  }
  if (issues.length > 0) return issues;

  const pts = facePoints(m, f);
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) {
      issues.push({ code: 'NON_FINITE_COORD', faceId: f.id, vertexId: f.loop[i], message: `面 ${f.id}：顶点 ${f.loop[i]} 坐标不是有限数 (${p})` });
    }
  }
  if (issues.length > 0) return issues;

  const nv = newellNormal(pts);
  const area2 = len(nv);
  const hasArea = area2 / 2 > AREA_EPS;
  if (!hasArea) {
    issues.push({
      code: 'ZERO_AREA',
      faceId: f.id,
      message: `面 ${f.id}：面积过小（|法向|/2 = ${(area2 / 2).toExponential(3)} <= ${AREA_EPS.toExponential(0)}），视为零面积`,
    });
  } else {
    // 平面性：所有顶点到拟合平面的距离 <= EPS
    const un = norm(nv);
    const c = centroid(pts);
    let worst = 0;
    let worstVid = f.loop[0];
    for (let i = 0; i < n; i++) {
      const d = Math.abs(dot([pts[i][0] - c[0], pts[i][1] - c[1], pts[i][2] - c[2]], un));
      if (d > worst) { worst = d; worstVid = f.loop[i]; }
    }
    if (worst > EPS) {
      issues.push({
        code: 'NON_PLANAR',
        faceId: f.id,
        vertexId: worstVid,
        message: `面 ${f.id}：非平面，顶点 ${worstVid} 距拟合平面 ${worst.toExponential(3)}（容差 ${EPS}）`,
      });
    }
  }

  // 简单多边形（无自交）：非相邻边不得相交/接触。
  // 自交四边形（蝴蝶结）有向面积恒为零，因此本检测独立于面积：
  // 丢弃延伸最小的轴（近平面的法向）做投影，对退化面同样有效。
  const dropAxis = (() => {
    let best = 0, bestLen = Infinity;
    for (let k = 0; k < 3; k++) {
      let mn = Infinity, mx = -Infinity;
      for (const p of pts) { mn = Math.min(mn, p[k]); mx = Math.max(mx, p[k]); }
      if (mx - mn < bestLen) { bestLen = mx - mn; best = k; }
    }
    return best;
  })();
  const p2: [number, number][] = pts.map((p) =>
    dropAxis === 0 ? [p[1], p[2]] : dropAxis === 1 ? [p[0], p[2]] : [p[0], p[1]],
  );
  for (let i = 0; i < n; i++) {
    const i2 = (i + 1) % n;
    for (let j = i + 1; j < n; j++) {
      if (j === i + 1) continue; // 相邻边共享端点 i+1
      if (i === 0 && j === n - 1) continue; // 首尾边相邻
      const j2 = (j + 1) % n;
      if (segmentsIntersect(p2[i], p2[i2], p2[j], p2[j2])) {
        issues.push({
          code: 'SELF_INTERSECT',
          faceId: f.id,
          edge: [f.loop[i], f.loop[i2]],
          message: `面 ${f.id}：边 (${f.loop[i]}→${f.loop[i2]}) 与边 (${f.loop[j]}→${f.loop[j2]}) 相交，面环自交`,
        });
      }
    }
  }
  return issues;
}

// ---------- 整网校验 ----------

export function validateMesh(m: Mesh): Issue[] {
  const issues: Issue[] = [];
  for (const f of m.faces.values()) issues.push(...validateFace(m, f));

  // 边流形：一条无向边最多 2 面；2 面时方向必须相反
  const edges = buildEdgeMap(m);
  for (const e of edges.values()) {
    if (e.uses.length > 2) {
      issues.push({
        code: 'EDGE_MULTI_FACE',
        edge: [e.a, e.b],
        message: `边 (${e.a}, ${e.b}) 被 ${e.uses.length} 个面共用（面 ${e.uses.map((u) => u.faceId).join(', ')}），最多允许 2 个`,
      });
    } else if (e.uses.length === 2) {
      const [u1, u2] = e.uses;
      if (u1.from === u2.from) {
        issues.push({
          code: 'EDGE_SAME_DIR',
          edge: [e.a, e.b],
          message: `边 (${e.a}, ${e.b}) 被面 ${u1.faceId} 与面 ${u2.faceId} 以相同方向引用（共边两面方向必须相反）`,
        });
      }
    }
  }

  // 顶点扇区：每个顶点的邻面经共享边应连成单一扇区（link 连通）
  const link = new Map<number, Map<number, number>>(); // v -> (neighbor -> count)
  for (const f of m.faces.values()) {
    const n = f.loop.length;
    for (let i = 0; i < n; i++) {
      const v = f.loop[i];
      const prev = f.loop[(i - 1 + n) % n];
      const next = f.loop[(i + 1) % n];
      let nb = link.get(v);
      if (!nb) { nb = new Map(); link.set(v, nb); }
      nb.set(prev, (nb.get(prev) ?? 0) + 1);
      nb.set(next, (nb.get(next) ?? 0) + 1);
    }
  }
  for (const [v, nb] of link) {
    // 并查集统计 link 连通分量
    const parent = new Map<number, number>();
    const find = (x: number): number => {
      let r = x;
      while (parent.get(r) !== r) r = parent.get(r)!;
      let cur = x;
      while (parent.get(cur) !== cur) { const nxt = parent.get(cur)!; parent.set(cur, r); cur = nxt; }
      return r;
    };
    for (const k of nb.keys()) parent.set(k, k);
    // 按面建立 neighbor 之间的 link 边（同一面内 prev-v-next 连接 prev 与 next）
    const linkEdges: [number, number][] = [];
    for (const f of m.faces.values()) {
      const idx = f.loop.indexOf(v);
      if (idx < 0) continue;
      const n = f.loop.length;
      const prev = f.loop[(idx - 1 + n) % n];
      const next = f.loop[(idx + 1) % n];
      linkEdges.push([prev, next]);
    }
    for (const [a, b] of linkEdges) {
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    }
    const roots = new Set<number>();
    for (const k of nb.keys()) roots.add(find(k));
    if (roots.size > 1) {
      issues.push({
        code: 'VERTEX_LINK_SPLIT',
        vertexId: v,
        message: `顶点 ${v}：邻面在该顶点处形成 ${roots.size} 个仅靠点接触的扇区（非流形顶点）`,
      });
    }
  }
  return issues;
}

/** 顶点 v 是否被面 f 引用。 */
export function faceUsesVertex(f: Face, v: number): boolean {
  return f.loop.includes(v);
}

/** 顶点间距离检查辅助（导入核对用）：报告间距 <= EPS 的不同顶点对数量（不合并，仅提示）。 */
export function countCloseVertexPairs(m: Mesh): number {
  const vs = [...m.vertices.values()];
  let count = 0;
  for (let i = 0; i < vs.length; i++) {
    for (let j = i + 1; j < vs.length; j++) {
      if (dist(vs[i].p, vs[j].p) <= EPS) count++;
    }
  }
  return count;
}
