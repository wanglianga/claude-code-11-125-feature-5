/**
 * 边坍缩网格简化（从父任务模型生成独立低模候选）。
 *
 * 唯一允许的局部操作：把一条「非锁定边」的两个端点合并到它们的中点。
 *  - 边界顶点、锁边端点一律不许移动（相关边直接排除，不参与排序）；
 *  - 坍缩后包含原边两个端点的关联三角形坍成线/点，移除；
 *  - 其余三角形只允许改写顶点引用，不得翻向、退化、自交或破坏流形；
 *  - 每次接受坍缩后都对「原始参照表面」重算双向测点误差，超过阈值立即回退；
 *  - 原模型永不修改：全程在三角化克隆体上进行。
 *
 * 两条候选排序策略共用同一中点操作与同一套验收限制：
 *  - length ：按边当前长度升序，维护简单，但可能先削掉短尖脊；
 *  - quadric：Garland–Heckbergh 型二次误差，每个顶点累计所承接原始面的
 *    单位法向平面距离平方项（Q = Σ(nnᵀ, -n·d; …)），合并后 Q 继续相加，
 *    每轮按当前端点 Q 在中点处重评邻边成本，排序更顾及原形。
 */
import {
  EPS,
  Mesh,
  Vec3,
  VId,
  cloneMesh,
  dist,
  dot,
  facePoints,
  newellNormal,
  norm,
  scale,
  add,
  len,
} from './types';
import { buildEdgeMap, edgeKey, validateMesh } from './validate';
import { triangulateMesh, triangleCountOf, TriangulatedMesh } from './triangulate';
import { ERROR_DISCLAIMER, HausdorffResult, sampledHausdorff } from './error';

export type SimplifyStrategy = 'length' | 'quadric';

export type RejectReason =
  | 'locked'
  | 'locked-endpoint'
  | 'boundary-vertex'
  | 'flip'
  | 'degenerate'
  | 'non-planar'
  | 'self-intersect'
  | 'non-manifold'
  | 'error-exceeded';

export const REJECT_TEXT: Record<RejectReason, string> = {
  locked: '锁边本身禁止坍缩',
  'locked-endpoint': '端点属于锁边，锁边端点不许移动',
  'boundary-vertex': '端点是边界顶点，边界顶点不许移动',
  flip: '坍缩会使关联三角形翻向（法向夹角超限）',
  degenerate: '产生退化面（重复顶点/零面积）',
  'non-planar': '产生非平面三角形',
  'self-intersect': '产生自交面',
  'non-manifold': '破坏流形（边多面、共边同向或顶点扇区分裂）',
  'error-exceeded': '坍缩后双向测点误差超过阈值，已回退',
};

/**
 * 翻向判据：关联三角形新法向与旧法向夹角达到/超过 90°（点积 ≤ 0）即视为翻面。
 * 轻微法向偏转不算翻向——那是形状偏差，由测点误差阈值门单独把关；
 * 零面积退化、自交、流形破坏则由 validateMesh 独立拦截。
 */
const FLIP_COS = 0;

export interface EdgeAttempt {
  iteration: number;
  edge: [VId, VId];
  key: string;
  cost: number;
  status: 'accepted' | 'rejected';
  reason?: RejectReason;
  /** 接受时：本次坍缩移除（坍成线）的三角形面 id。 */
  removedFaces?: number[];
  /** 接受时：坍缩后的累计测点误差。 */
  errorAfter?: number;
}

export interface EdgeRank {
  key: string;
  a: VId;
  b: VId;
  length: number;
  cost: number;
  eligible: boolean;
  reason?: RejectReason;
  locked: boolean;
  boundary: boolean;
}

export type StopReason = 'target-reached' | 'budget-exhausted' | 'no-candidate';

export const STOP_TEXT: Record<StopReason, string> = {
  'target-reached': '达到目标三角数，停止',
  'budget-exhausted': '尝试预算用尽，停止（不代表全局不可简化）',
  'no-candidate': '当前没有任何可接受候选边，停止（不代表全局不可简化）',
};

export interface SimplifyOptions {
  /** 用户指定的锁边（无向顶点对）。 */
  lockedEdges: [VId, VId][];
  /** 目标三角数；达到即停。 */
  targetTriangles: number;
  /** 双向测点误差阈值，严格大于才算违规。 */
  errorThreshold: number;
  strategy: SimplifyStrategy;
  /** 最大坍缩尝试次数（含被拒绝的尝试），默认取边数。 */
  budget?: number;
}

export interface SimplifyReport {
  strategy: SimplifyStrategy;
  targetTriangles: number;
  errorThreshold: number;
  initialTriangles: number;
  finalTriangles: number;
  initialVertices: number;
  finalVertices: number;
  acceptedCollapses: number;
  rejectedAttempts: number;
  removedTriangles: number;
  attempts: EdgeAttempt[];
  stopReason: StopReason;
  finalError: HausdorffResult;
  lockedEdgeKeys: string[];
  disclaimer: string;
}

export interface SimplifyResult {
  /** 原始参照（三角化后的原模型，与输入同几何，独立副本）。 */
  reference: TriangulatedMesh;
  /** 低模候选（独立网格，原输入未被修改）。 */
  candidate: Mesh;
  report: SimplifyReport;
}

// ---------- 二次误差（quadric）----------
// 对称 4×4 矩阵存 10 个独立分量：
// [a11 a12 a13 a14
//  a12 a22 a23 a24
//  a13 a23 a33 a34
//  a14 a24 a34 a44]
type Q = Float64Array;

function planeQuadric(n: Vec3, d: number): Q {
  const [a, b, c] = n;
  return new Float64Array([
    a * a, a * b, a * c, a * d,
    b * b, b * c, b * d,
    c * c, c * d,
    d * d,
  ]);
}

function addQ(x: Q, y: Q): Q {
  const out = new Float64Array(10);
  for (let i = 0; i < 10; i++) out[i] = x[i] + y[i];
  return out;
}

function evalQ(q: Q, p: Vec3): number {
  const [x, y, z] = p;
  return (
    q[0] * x * x + 2 * q[1] * x * y + 2 * q[2] * x * z + 2 * q[3] * x +
    q[4] * y * y + 2 * q[5] * y * z + 2 * q[6] * y +
    q[7] * z * z + 2 * q[8] * z +
    q[9]
  );
}

/** 顶点初始 Q：累计所有关联原始三角形平面的单位法向平面距离平方项。 */
export function initQuadrics(m: Mesh): Map<VId, Q> {
  const qs = new Map<VId, Q>();
  for (const vid of m.vertices.keys()) qs.set(vid, new Float64Array(10));
  for (const f of m.faces.values()) {
    const pts = facePoints(m, f);
    const n = norm(newellNormal(pts));
    const d = -dot(n, pts[0]);
    const pq = planeQuadric(n, d);
    for (const vid of f.loop) qs.set(vid, addQ(qs.get(vid)!, pq));
  }
  return qs;
}

// ---------- 顶点/边分类 ----------

interface EdgeClassification {
  boundaryVerts: Set<VId>;
  lockedVerts: Set<VId>;
  lockedKeys: Set<string>;
}

function classify(m: Mesh, lockedEdges: [VId, VId][]): EdgeClassification {
  const boundaryVerts = new Set<VId>();
  for (const e of buildEdgeMap(m).values()) {
    if (e.uses.length === 1) {
      boundaryVerts.add(e.a);
      boundaryVerts.add(e.b);
    }
  }
  const lockedVerts = new Set<VId>();
  const lockedKeys = new Set<string>();
  for (const [a, b] of lockedEdges) {
    if (!m.vertices.has(a) || !m.vertices.has(b)) continue;
    lockedKeys.add(edgeKey(a, b));
    lockedVerts.add(a);
    lockedVerts.add(b);
  }
  return { boundaryVerts, lockedVerts, lockedKeys };
}

function edgeIneligibleReason(
  a: VId,
  b: VId,
  cls: EdgeClassification,
): RejectReason | null {
  if (cls.lockedKeys.has(edgeKey(a, b))) return 'locked';
  if (cls.lockedVerts.has(a) || cls.lockedVerts.has(b)) return 'locked-endpoint';
  if (cls.boundaryVerts.has(a) || cls.boundaryVerts.has(b)) return 'boundary-vertex';
  return null;
}

/** 供 UI 展示的边排序表：成本、是否可试、不可试原因（两路策略同一筛选规则）。 */
export function rankEdges(
  m: Mesh,
  lockedEdges: [VId, VId][],
  strategy: SimplifyStrategy,
  quadrics?: Map<VId, Q>,
): EdgeRank[] {
  const cls = classify(m, lockedEdges);
  const ranks: EdgeRank[] = [];
  for (const e of buildEdgeMap(m).values()) {
    const pa = m.vertices.get(e.a)!.p;
    const pb = m.vertices.get(e.b)!.p;
    const length = dist(pa, pb);
    const mid = scale(add(pa, pb), 0.5);
    let cost: number;
    if (strategy === 'length') {
      cost = length;
    } else {
      const qa = quadrics!.get(e.a)!;
      const qb = quadrics!.get(e.b)!;
      // 合并后继续相加：候选成本取 (Qa+Qb) 在中点处的平面距离平方项
      cost = evalQ(addQ(qa, qb), mid);
    }
    const reason = edgeIneligibleReason(e.a, e.b, cls);
    ranks.push({
      key: edgeKey(e.a, e.b),
      a: e.a,
      b: e.b,
      length,
      cost,
      eligible: reason === null,
      reason: reason ?? undefined,
      locked: cls.lockedKeys.has(edgeKey(e.a, e.b)),
      boundary: e.uses.length === 1,
    });
  }
  // 可试边按成本升序；不可试边排末尾；同价按 key 保证确定性
  ranks.sort((x, y) => {
    if (x.eligible !== y.eligible) return x.eligible ? -1 : 1;
    if (Math.abs(x.cost - y.cost) > 1e-15) return x.cost - y.cost;
    return x.key.localeCompare(y.key, undefined, { numeric: true });
  });
  return ranks;
}

// ---------- 单次中点坍缩（在候选网格上试做）----------

function faceNormals(m: Mesh): Map<number, Vec3> {
  const out = new Map<number, Vec3>();
  for (const f of m.faces.values()) out.set(f.id, norm(newellNormal(facePoints(m, f))));
  return out;
}

function mapValidateCode(code: string): RejectReason {
  switch (code) {
    case 'ZERO_AREA':
    case 'LOOP_TOO_SHORT':
    case 'LOOP_REPEAT_VERTEX':
      return 'degenerate';
    case 'NON_PLANAR':
      return 'non-planar';
    case 'SELF_INTERSECT':
      return 'self-intersect';
    default:
      return 'non-manifold';
  }
}

/**
 * 试做一次中点坍缩。成功返回新网格（克隆），失败返回拒绝原因。
 * 验收顺序：翻向 → 整网校验（退化/平面/自交/流形）。
 */
function tryCollapse(
  m: Mesh,
  a: VId,
  b: VId,
): { ok: true; mesh: Mesh; removedFaces: number[] } | { ok: false; reason: RejectReason } {
  const cand = cloneMesh(m);
  const before = faceNormals(cand);
  const mid = scale(add(cand.vertices.get(a)!.p, cand.vertices.get(b)!.p), 0.5);

  // 关联面分类：同时含 a,b 的面将坍成线/点 → 移除；其余改写引用
  const removedFaces: number[] = [];
  for (const f of [...cand.faces.values()]) {
    const hasA = f.loop.includes(a);
    const hasB = f.loop.includes(b);
    if (hasA && hasB) removedFaces.push(f.id);
  }
  for (const fid of removedFaces) cand.faces.delete(fid);
  for (const f of cand.faces.values()) {
    if (f.loop.includes(b)) f.loop = f.loop.map((v) => (v === b ? a : v));
  }
  cand.vertices.get(a)!.p = mid;
  cand.vertices.delete(b);

  // 翻向检查：只对仍然存在的原关联面比对新旧法向
  for (const f of cand.faces.values()) {
    const n0 = before.get(f.id);
    if (!n0) continue;
    const n1 = norm(newellNormal(facePoints(cand, f)));
    if (len(n1) === 0) return { ok: false, reason: 'degenerate' };
    if (dot(n0, n1) < FLIP_COS) return { ok: false, reason: 'flip' };
  }

  // 整网校验：退化、平面性、自交、边流形、顶点扇区
  const issues = validateMesh(cand);
  if (issues.length > 0) return { ok: false, reason: mapValidateCode(issues[0].code) };

  return { ok: true, mesh: cand, removedFaces };
}

// ---------- 主流程 ----------

export function simplifyMesh(source: Mesh, opts: SimplifyOptions): SimplifyResult {
  if (!Number.isFinite(opts.targetTriangles) || opts.targetTriangles < 1) {
    throw new Error('目标三角数必须是 >= 1 的有限数');
  }
  if (!Number.isFinite(opts.errorThreshold) || opts.errorThreshold < 0) {
    throw new Error('测点误差阈值必须是 >= 0 的有限数');
  }

  // 1) 多边面合法三角化（克隆，原模型不动）
  const reference = triangulateMesh(source);
  const initialTriangles = reference.mesh.faces.size;
  if (initialTriangles !== triangleCountOf(source)) {
    throw new Error('三角化三角形计数异常，终止简化');
  }

  let current = cloneMesh(reference.mesh);
  let quadrics = initQuadrics(current);
  const cls = classify(current, opts.lockedEdges);
  const budget = opts.budget ?? buildEdgeMap(current).size;

  const attempts: EdgeAttempt[] = [];
  let accepted = 0;
  let rejected = 0;
  let removedTriangles = 0;
  let stopReason: StopReason;
  let finalError = sampledHausdorff(reference.mesh, current);

  // 两次「接受坍缩」之间，被几何/误差规则拒绝的边不再重试；
  // 一旦有坍缩被接受，网格改变，集合清空后重新排序评估。
  let deadKeys = new Set<string>();
  let iteration = 0;
  while (current.faces.size > opts.targetTriangles) {
    const ranks = rankEdges(current, opts.lockedEdges, opts.strategy, quadrics);
    const choice = ranks.find((r) => r.eligible && !deadKeys.has(r.key));
    if (!choice) {
      // 所有可试边都已被规则拒绝（或根本不存在可试边）：当前无候选
      stopReason = 'no-candidate';
      break;
    }
    if (iteration >= budget) {
      stopReason = 'budget-exhausted';
      break;
    }
    iteration++;

    const trial = tryCollapse(current, choice.a, choice.b);
    if (!trial.ok) {
      rejected++;
      deadKeys.add(choice.key);
      attempts.push({
        iteration,
        edge: [choice.a, choice.b],
        key: choice.key,
        cost: choice.cost,
        status: 'rejected',
        reason: trial.reason,
      });
      continue;
    }

    // 测点误差门：相对原始参照表面的双向最大值
    const error = sampledHausdorff(reference.mesh, trial.mesh);
    if (error.max > opts.errorThreshold + EPS) {
      rejected++;
      deadKeys.add(choice.key);
      attempts.push({
        iteration,
        edge: [choice.a, choice.b],
        key: choice.key,
        cost: choice.cost,
        status: 'rejected',
        reason: 'error-exceeded',
        errorAfter: error.max,
      });
      continue; // 回退：current 未被替换
    }

    // 接受：quadric 相加（a 承接 b 的全部平面误差项），其余顶点不变
    const qa = quadrics.get(choice.a)!;
    const qb = quadrics.get(choice.b)!;
    quadrics.set(choice.a, addQ(qa, qb));
    quadrics.delete(choice.b);

    current = trial.mesh;
    accepted++;
    removedTriangles += trial.removedFaces.length;
    finalError = error;
    deadKeys = new Set();
    attempts.push({
      iteration,
      edge: [choice.a, choice.b],
      key: choice.key,
      cost: choice.cost,
      status: 'accepted',
      removedFaces: trial.removedFaces,
      errorAfter: error.max,
    });
  }
  if (current.faces.size <= opts.targetTriangles) stopReason = 'target-reached';

  return {
    reference,
    candidate: current,
    report: {
      strategy: opts.strategy,
      targetTriangles: opts.targetTriangles,
      errorThreshold: opts.errorThreshold,
      initialTriangles,
      finalTriangles: current.faces.size,
      initialVertices: reference.mesh.vertices.size,
      finalVertices: current.vertices.size,
      acceptedCollapses: accepted,
      rejectedAttempts: rejected,
      removedTriangles,
      attempts,
      stopReason: stopReason!,
      finalError,
      lockedEdgeKeys: [...cls.lockedKeys],
      disclaimer: ERROR_DISCLAIMER,
    },
  };
}
