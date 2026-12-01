/**
 * 测点误差：两张（三角）网格之间的离散、双向、最近距离度量。
 *
 * 测点集合（每张网格各取一次）：
 *  1. 全部顶点；
 *  2. 每条无向边的中点；
 *  3. 每个三角形的重心。
 * 对每个测点求到「另一张表面」（全部三角形）的最近距离，两个方向各自取最大值，
 * 总误差 = max(原网格测点 → 候选表面, 候选测点 → 原表面)，即离散双向 Hausdorff 距离。
 *
 * 重要口径声明（UI 必须原样展示）：
 * 测点误差只覆盖上述离散测点，**不代表整个连续表面的严格误差上界**——
 * 两片三角面内部可能在远离测点处相互穿透或鼓包而不被测点发现。
 */
import { FId, Mesh, Vec3, centroid, dot, scale, sub, add } from './types';
import { buildEdgeMap } from './validate';

/** 页面与日志统一引用的口径声明，禁止在 UI 省略。 */
export const ERROR_DISCLAIMER =
  '测点误差仅覆盖顶点、边中点与三角形重心等离散测点，是离散双向最近距离的最大值，不代表整个连续表面的严格误差上界。';

export interface Tri {
  faceId: FId;
  a: Vec3;
  b: Vec3;
  c: Vec3;
  min: Vec3;
  max: Vec3;
}

/** 从纯三角网格展开三角形（含 AABB，用于廉价剔除）。 */
export function buildTriangles(m: Mesh): Tri[] {
  const tris: Tri[] = [];
  for (const f of m.faces.values()) {
    if (f.loop.length !== 3) {
      throw new Error(`buildTriangles 要求纯三角网格，面 ${f.id} 有 ${f.loop.length} 个顶点`);
    }
    const a = m.vertices.get(f.loop[0])!.p;
    const b = m.vertices.get(f.loop[1])!.p;
    const c = m.vertices.get(f.loop[2])!.p;
    tris.push({
      faceId: f.id,
      a, b, c,
      min: [Math.min(a[0], b[0], c[0]), Math.min(a[1], b[1], c[1]), Math.min(a[2], b[2], c[2])],
      max: [Math.max(a[0], b[0], c[0]), Math.max(a[1], b[1], c[1]), Math.max(a[2], b[2], c[2])],
    });
  }
  return tris;
}

export type SampleKind = 'vertex' | 'edge-mid' | 'centroid';

export interface SamplePoint {
  p: Vec3;
  kind: SampleKind;
  /** 来源定位：顶点 id / 边端点 / 面 id。 */
  ref: string;
}

/** 取一张三角网格的全部测点：顶点 + 边中点 + 三角形重心。 */
export function samplePoints(m: Mesh): SamplePoint[] {
  const out: SamplePoint[] = [];
  for (const v of m.vertices.values()) {
    out.push({ p: v.p, kind: 'vertex', ref: `v${v.id}` });
  }
  const edges = buildEdgeMap(m);
  for (const e of edges.values()) {
    const a = m.vertices.get(e.a)!.p;
    const b = m.vertices.get(e.b)!.p;
    out.push({ p: scale(add(a, b), 0.5), kind: 'edge-mid', ref: `e(${e.a},${e.b})` });
  }
  for (const f of m.faces.values()) {
    const pts = f.loop.map((vid) => m.vertices.get(vid)!.p);
    out.push({ p: centroid(pts), kind: 'centroid', ref: `f${f.id}` });
  }
  return out;
}

/**
 * 点到三角形的最近点（Ericson, Real-Time Collision Detection 第 5.1.5 节），
 * 依次判定三个顶点区、三条边区，最后重心坐标内点。
 */
export function closestPointOnTri(p: Vec3, t: Tri): Vec3 {
  const { a, b, c } = t;
  const ab = sub(b, a);
  const ac = sub(c, a);
  const ap = sub(p, a);
  const d1 = dot(ab, ap);
  const d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a;

  const bp = sub(p, b);
  const d3 = dot(ab, bp);
  const d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b;

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    return add(a, scale(ab, v));
  }

  const cp = sub(p, c);
  const d5 = dot(ab, cp);
  const d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c;

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    return add(a, scale(ac, w));
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
    return add(b, scale(sub(c, b), w));
  }

  const denom = 1 / Math.max(va + vb + vc, 1e-30);
  const v = vb * denom;
  const w = vc * denom;
  return add(a, add(scale(ab, v), scale(ac, w)));
}

const dist3 = (a: Vec3, b: Vec3): number => {
  const x = a[0] - b[0], y = a[1] - b[1], z = a[2] - b[2];
  return Math.hypot(x, y, z);
};

/** 点到三角表面的最近距离（AABB 廉价剔除后逐三角形求最近点）。 */
export function pointToSurfaceDistance(p: Vec3, tris: Tri[]): number {
  let best = Infinity;
  for (const t of tris) {
    if (
      p[0] < t.min[0] - best || p[0] > t.max[0] + best ||
      p[1] < t.min[1] - best || p[1] > t.max[1] + best ||
      p[2] < t.min[2] - best || p[2] > t.max[2] + best
    ) {
      continue;
    }
    const d = dist3(p, closestPointOnTri(p, t));
    if (d < best) best = d;
  }
  return best;
}

export interface DirectionalError {
  max: number;
  /** 达到最大值的测点（多个时取第一个），供 UI 标注。 */
  worst: { sample: SamplePoint; distance: number };
  sampleCount: number;
}

export interface HausdorffResult {
  /** 双向最大值，即本模块口径下的「测点误差」。 */
  max: number;
  /** 原网格测点 → 候选表面。 */
  refToCandidate: DirectionalError;
  /** 候选网格测点 → 原表面。 */
  candidateToRef: DirectionalError;
  sampleCounts: { ref: number; candidate: number };
  triangleCounts: { ref: number; candidate: number };
}

function oneWay(samples: SamplePoint[], target: Tri[]): DirectionalError {
  let max = 0;
  let worst: DirectionalError['worst'] = { sample: samples[0], distance: 0 };
  for (const s of samples) {
    const d = pointToSurfaceDistance(s.p, target);
    if (d > max) {
      max = d;
      worst = { sample: s, distance: d };
    }
  }
  return { max, worst, sampleCount: samples.length };
}

/**
 * 双向测点误差：ref 为原始参照网格，cand 为当前候选网格（两者都须为纯三角网格）。
 */
export function sampledHausdorff(ref: Mesh, cand: Mesh): HausdorffResult {
  const refTris = buildTriangles(ref);
  const candTris = buildTriangles(cand);
  const refSamples = samplePoints(ref);
  const candSamples = samplePoints(cand);
  const refToCandidate = oneWay(refSamples, candTris);
  const candidateToRef = oneWay(candSamples, refTris);
  return {
    max: Math.max(refToCandidate.max, candidateToRef.max),
    refToCandidate,
    candidateToRef,
    sampleCounts: { ref: refSamples.length, candidate: candSamples.length },
    triangleCounts: { ref: refTris.length, candidate: candTris.length },
  };
}
