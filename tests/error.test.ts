import { describe, expect, it } from 'vitest';
import { addFace, addVertex, createMesh } from '../src/mesh/types';
import { buildEdgeMap } from '../src/mesh/validate';
import {
  HausdorffResult,
  closestPointOnTri,
  buildTriangles,
  pointToSurfaceDistance,
  samplePoints,
  sampledHausdorff,
  ERROR_DISCLAIMER,
} from '../src/mesh/error';

/** 4×4 顶点平面网格（z=0），9 四边面 → 三角化后 18 三角，4 个内部顶点。 */
function planarGrid4x4() {
  const m = createMesh();
  const grid: number[][] = [];
  for (let i = 0; i < 4; i++) {
    grid[i] = [];
    for (let j = 0; j < 4; j++) grid[i][j] = addVertex(m, [i, j, 0]);
  }
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      addFace(m, [grid[i][j], grid[i + 1][j], grid[i + 1][j + 1], grid[i][j + 1]]);
    }
  }
  return m;
}

describe('测点集合', () => {
  it('测点 = 顶点 + 边中点 + 三角重心，数量正确', () => {
    const m = planarGrid4x4();
    const { mesh } = requireTri(m);
    const edges = buildEdgeMap(mesh);
    const samples = samplePoints(mesh);
    expect(samples.length).toBe(mesh.vertices.size + edges.size + mesh.faces.size);
    const kinds = samples.reduce<Record<string, number>>((acc, s) => {
      acc[s.kind] = (acc[s.kind] ?? 0) + 1;
      return acc;
    }, {});
    expect(kinds.vertex).toBe(mesh.vertices.size);
    expect(kinds['edge-mid']).toBe(edges.size);
    expect(kinds.centroid).toBe(mesh.faces.size);
  });

  it('同一网格对自身的双向测点误差为 0', () => {
    const m = requireTri(planarGrid4x4()).mesh;
    const h = sampledHausdorff(m, m);
    expect(h.max).toBeLessThan(1e-12);
    expect(h.refToCandidate.max).toBeLessThan(1e-12);
    expect(h.candidateToRef.max).toBeLessThan(1e-12);
  });
});

describe('点到三角形最近距离', () => {
  it('内点投影：垂足在三角形内，距离为垂直距离', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [4, 0, 0]);
    const c = addVertex(m, [0, 4, 0]);
    addFace(m, [a, b, c]);
    const tris = buildTriangles(m);
    expect(pointToSurfaceDistance([1, 1, 0.7], tris)).toBeCloseTo(0.7, 10);
    expect(pointToSurfaceDistance([1, 1, -2], tris)).toBeCloseTo(2, 10);
  });

  it('外点：最近点落在边/顶点上', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [2, 0, 0]);
    const c = addVertex(m, [0, 2, 0]);
    addFace(m, [a, b, c]);
    const tris = buildTriangles(m);
    // (3, 3, 0) 的最近点是三角形顶点 c? 实际最近为 (1,1,0) 斜边点，距离 sqrt(8)
    expect(pointToSurfaceDistance([3, 3, 0], tris)).toBeCloseTo(Math.hypot(2, 2), 10);
    // 沿 x 轴外侧：最近点为 b=(2,0,0)
    expect(pointToSurfaceDistance([3, 0, 0], tris)).toBeCloseTo(1, 10);
  });

  it('closestPointOnTri 返回面上最近点', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [2, 0, 0]);
    const c = addVertex(m, [0, 2, 0]);
    addFace(m, [a, b, c]);
    const [t] = buildTriangles(m);
    const p = closestPointOnTri([1, 1, 0.5], t);
    expect(p[0]).toBeCloseTo(1, 9);
    expect(p[1]).toBeCloseTo(1, 9);
    expect(p[2]).toBeCloseTo(0, 9);
  });
});

describe('双向测点误差（离散 Hausdorff）', () => {
  it('整体平移的网格：误差等于平移量（双向一致）', () => {
    const base = requireTri(planarGrid4x4()).mesh;
    const shifted = requireTri(planarGrid4x4()).mesh;
    for (const v of shifted.vertices.values()) v.p = [v.p[0], v.p[1], v.p[2] + 0.3];
    const h: HausdorffResult = sampledHausdorff(base, shifted);
    expect(h.max).toBeCloseTo(0.3, 9);
    expect(h.refToCandidate.max).toBeCloseTo(0.3, 9);
    expect(h.candidateToRef.max).toBeCloseTo(0.3, 9);
  });

  it('口径声明存在且明确「非严格误差上界」', () => {
    expect(ERROR_DISCLAIMER).toContain('不代表整个连续表面的严格误差上界');
    expect(ERROR_DISCLAIMER).toContain('顶点');
    expect(ERROR_DISCLAIMER).toContain('边中点');
    expect(ERROR_DISCLAIMER).toContain('重心');
  });
});

// 测试内局部三角化（避免与 triangulate.test 循环依赖）
import { triangulateMesh } from '../src/mesh/triangulate';
function requireTri(m: ReturnType<typeof planarGrid4x4>) {
  return triangulateMesh(m);
}
