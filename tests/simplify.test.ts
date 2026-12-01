import { describe, expect, it } from 'vitest';
import { addFace, addVertex, createMesh, dist } from '../src/mesh/types';
import { buildEdgeMap, edgeKey, validateMesh } from '../src/mesh/validate';
import { makeBox, makeRidgeSheet, makeTray } from '../src/mesh/templates';
import { triangulateMesh, triangleCountOf } from '../src/mesh/triangulate';
import { sampledHausdorff } from '../src/mesh/error';
import {
  REJECT_TEXT,
  STOP_TEXT,
  initQuadrics,
  rankEdges,
  simplifyMesh,
} from '../src/mesh/simplify';
import { exportOBJ, importOBJ } from '../src/mesh/obj';
import { History, restoreSnapshot, snapshotOf } from '../src/mesh/history';

/** 4×4 顶点平面网格（z=0），内部边坍缩误差恒为 0。 */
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

describe('三角化前置：简化从三角化克隆体开始，原模型不动', () => {
  it('报告的初始三角数 = 三角化计数；输入网格面/顶点数不变', () => {
    const src = makeTray();
    const beforeFaces = src.faces.size;
    const r = simplifyMesh(src, { lockedEdges: [], targetTriangles: 4, errorThreshold: 1, strategy: 'length' });
    expect(r.report.initialTriangles).toBe(triangleCountOf(src));
    expect(src.faces.size).toBe(beforeFaces);
    // 参照与输入同几何但相互独立
    expect(r.reference.mesh).not.toBe(src);
    expect(validateMesh(r.reference.mesh)).toEqual([]);
  });
});

describe('唯一操作：非锁定边两端点合并到中点', () => {
  it('平面网格坍缩到拓扑下限：每次接受都把两端点放到中点，且误差为 0', () => {
    const src = planarGrid4x4();
    const r = simplifyMesh(src, { lockedEdges: [], targetTriangles: 12, errorThreshold: 1, strategy: 'length' });
    expect(r.report.stopReason).toBe('target-reached');
    expect(r.report.finalTriangles).toBe(12);
    expect(validateMesh(r.candidate)).toEqual([]);
    // 平面表面未改变 → 测点误差为 0
    expect(r.report.finalError.max).toBeLessThan(1e-10);
    // 每个接受坍缩：记录了移除的三角形，且坍缩后误差不超阈值
    for (const a of r.report.attempts) {
      if (a.status === 'accepted') {
        expect(a.removedFaces!.length).toBeGreaterThanOrEqual(2);
        expect(a.errorAfter!).toBeLessThanOrEqual(1 + 1e-9);
      }
    }
  });

  it('单次坍缩恰好移除 2 个坍成线的关联三角形，其余面保留', () => {
    const src = planarGrid4x4();
    const r = simplifyMesh(src, { lockedEdges: [], targetTriangles: triangleCountOf(src) - 2, errorThreshold: 1, strategy: 'length' });
    expect(r.report.acceptedCollapses).toBe(1);
    expect(r.report.attempts[0].removedFaces).toHaveLength(2);
    expect(r.report.finalTriangles).toBe(triangleCountOf(src) - 2);
  });

  it('中点位置正确：保留端点落在原两端点的中点，另一端点被删除', () => {
    const src = planarGrid4x4();
    const ref = triangulateMesh(src).mesh;
    const r = simplifyMesh(src, { lockedEdges: [], targetTriangles: triangleCountOf(src) - 2, errorThreshold: 1, strategy: 'length' });
    const [a, b] = r.report.attempts[0].edge;
    expect(r.candidate.vertices.has(a)).toBe(true);
    expect(r.candidate.vertices.has(b)).toBe(false);
    const pa = ref.vertices.get(a)!.p;
    const pb = ref.vertices.get(b)!.p;
    const mid = pa.map((x, k) => (x + pb[k]) / 2);
    const got = r.candidate.vertices.get(a)!.p;
    for (let k = 0; k < 3; k++) expect(got[k]).toBeCloseTo(mid[k], 12);
  });
});

describe('锁边与边界保护', () => {
  it('边界顶点坐标与 id 全部保持不变', () => {
    const ridge = makeRidgeSheet();
    const ref = triangulateMesh(ridge.mesh).mesh;
    const boundaryVerts = new Set<number>();
    for (const e of buildEdgeMap(ref).values()) {
      if (e.uses.length === 1) { boundaryVerts.add(e.a); boundaryVerts.add(e.b); }
    }
    const r = simplifyMesh(ridge.mesh, {
      lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.05, strategy: 'length',
    });
    for (const id of boundaryVerts) {
      const p0 = ref.vertices.get(id)!.p;
      const p1 = r.candidate.vertices.get(id)?.p;
      expect(p1).toBeDefined();
      for (let k = 0; k < 3; k++) expect(p1![k]).toBeCloseTo(p0[k], 12);
    }
  });

  it('锁边本身与锁边端点都不参与坍缩（接受记录里不出现锁边 key）', () => {
    const ridge = makeRidgeSheet();
    const lockedKeys = new Set(ridge.ridgeEdges.map(([a, b]) => edgeKey(a, b)));
    const r = simplifyMesh(ridge.mesh, {
      lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.05, strategy: 'quadric',
    });
    for (const a of r.report.attempts) {
      expect(lockedKeys.has(a.key)).toBe(false);
    }
    // 锁边端点全部保留且未移动
    const ref = r.reference.mesh;
    const endVerts = new Set(ridge.ridgeEdges.flat());
    for (const id of endVerts) {
      expect(r.candidate.vertices.has(id)).toBe(true);
      const p0 = ref.vertices.get(id)!.p;
      const p1 = r.candidate.vertices.get(id)!.p;
      for (let k = 0; k < 3; k++) expect(p1[k]).toBeCloseTo(p0[k], 12);
    }
  });

  it('rankEdges：锁边/锁边端点/边界边被标记为不可试并给出原因', () => {
    const ridge = makeRidgeSheet();
    const ref = triangulateMesh(ridge.mesh).mesh;
    const ranks = rankEdges(ref, ridge.ridgeEdges, 'length');
    const byKey = new Map(ranks.map((r) => [r.key, r]));
    // 锁边本身
    for (const [a, b] of ridge.ridgeEdges) {
      const rr = byKey.get(edgeKey(a, b))!;
      expect(rr.eligible).toBe(false);
      expect(['locked', 'locked-endpoint']).toContain(rr.reason);
    }
    // 至少存在一条因边界顶点被排除的边
    expect(ranks.some((r) => r.reason === 'boundary-vertex')).toBe(true);
    // 可试边确实存在
    expect(ranks.some((r) => r.eligible)).toBe(true);
  });
});

describe('尖脊开口板：同参数两路策略与拒绝原因', () => {
  const ridge = makeRidgeSheet();
  const opts = { lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.05 };

  it('模板自身合法：83 面 / 105 顶点 / 166 三角，含 6 脊线边与 4 孔洞边界', () => {
    expect(ridge.mesh.faces.size).toBe(83);
    expect(ridge.mesh.vertices.size).toBe(105);
    expect(triangleCountOf(ridge.mesh)).toBe(166);
    expect(ridge.ridgeEdges).toHaveLength(6);
    expect(ridge.holeBoundaryKeys).toHaveLength(4);
    expect(validateMesh(ridge.mesh)).toEqual([]);
    const edges = buildEdgeMap(triangulateMesh(ridge.mesh).mesh);
    for (const k of ridge.holeBoundaryKeys) expect(edges.get(k)!.uses.length).toBe(1);
  });

  it('边长度优先：达到目标，拒绝以误差超阈值为主，最终误差 ≤ 阈值', () => {
    const r = simplifyMesh(ridge.mesh, { ...opts, strategy: 'length' });
    expect(r.report.stopReason).toBe('target-reached');
    expect(r.report.finalTriangles).toBe(100);
    const reasons = new Set(r.report.attempts.filter((a) => a.status === 'rejected').map((a) => a.reason));
    expect(reasons.has('error-exceeded')).toBe(true);
    expect(r.report.finalError.max).toBeLessThanOrEqual(opts.errorThreshold + 1e-12);
    // 每次被误差门拒绝都记录了超阈的实测误差
    for (const a of r.report.attempts) {
      if (a.reason === 'error-exceeded') expect(a.errorAfter!).toBeGreaterThan(opts.errorThreshold);
    }
  });

  it('平面误差优先：同样达到目标，但拒绝次数更少且最终误差接近 0（排序顾及原形）', () => {
    const rL = simplifyMesh(ridge.mesh, { ...opts, strategy: 'length' });
    const rQ = simplifyMesh(ridge.mesh, { ...opts, strategy: 'quadric' });
    expect(rQ.report.stopReason).toBe('target-reached');
    expect(rQ.report.finalTriangles).toBe(100);
    expect(rQ.report.rejectedAttempts).toBeLessThan(rL.report.rejectedAttempts);
    expect(rQ.report.finalError.max).toBeLessThan(1e-9);
    // quadric 拒绝以翻向为主，而非误差超阈
    const qReasons = rQ.report.attempts.filter((a) => a.status === 'rejected').map((a) => a.reason);
    expect(qReasons.every((x) => x === 'flip')).toBe(true);
  });

  it('两路共用同一中点操作与同一验收：候选始终为合法流形', () => {
    for (const strategy of ['length', 'quadric'] as const) {
      const r = simplifyMesh(ridge.mesh, { ...opts, strategy });
      expect(validateMesh(r.candidate)).toEqual([]);
      for (const e of buildEdgeMap(r.candidate).values()) expect(e.uses.length).toBeLessThanOrEqual(2);
    }
  });

  it('小阈值（0.02）下无法达标：给出实际面数与 budget-exhausted，不谎报全局不可简化', () => {
    const r = simplifyMesh(ridge.mesh, {
      lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.02, strategy: 'length',
    });
    expect(r.report.stopReason).toBe('budget-exhausted');
    expect(r.report.finalTriangles).toBeGreaterThan(100);
    expect(STOP_TEXT[r.report.stopReason]).toContain('不代表全局不可简化');
    expect(r.report.finalError.max).toBeLessThanOrEqual(0.02 + 1e-12);
  });

  it('尝试预算生效：预算 3 时最多消费 3 条候选边', () => {
    const r = simplifyMesh(ridge.mesh, {
      lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.05, strategy: 'length', budget: 3,
    });
    expect(r.report.attempts).toHaveLength(3);
    expect(r.report.stopReason).toBe('budget-exhausted');
  });

  it('每条被拒边都带可读原因，原因文案表完整', () => {
    const r = simplifyMesh(ridge.mesh, { ...opts, strategy: 'length' });
    for (const a of r.report.attempts) {
      if (a.status === 'rejected') {
        expect(a.reason).toBeDefined();
        expect(REJECT_TEXT[a.reason!].length).toBeGreaterThan(0);
      }
    }
  });
});

describe('停止原因：无候选 vs 目标达成', () => {
  it('方盒压到 1 三角：流形/翻向限制下无可接受边，no-candidate 并保留实际面数', () => {
    const r = simplifyMesh(makeBox(), { lockedEdges: [], targetTriangles: 1, errorThreshold: 10, strategy: 'length' });
    expect(r.report.stopReason).toBe('no-candidate');
    expect(r.report.finalTriangles).toBeGreaterThan(1);
    expect(validateMesh(r.candidate)).toEqual([]);
    expect(STOP_TEXT['no-candidate']).toBeDefined();
  });

  it('非法参数抛错（目标 < 1、负阈值）', () => {
    const src = makeBox();
    expect(() => simplifyMesh(src, { lockedEdges: [], targetTriangles: 0, errorThreshold: 0.1, strategy: 'length' })).toThrow();
    expect(() => simplifyMesh(src, { lockedEdges: [], targetTriangles: 4, errorThreshold: -1, strategy: 'length' })).toThrow();
  });
});

describe('测点误差门：相对原始参照，逐次坍缩都不越阈', () => {
  it('对每次接受后的候选直接复算双向误差，与记录一致且不超阈', () => {
    const ridge = makeRidgeSheet();
    const r = simplifyMesh(ridge.mesh, {
      lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.05, strategy: 'length',
    });
    const direct = sampledHausdorff(r.reference.mesh, r.candidate);
    expect(direct.max).toBeCloseTo(r.report.finalError.max, 9);
    expect(direct.max).toBeLessThanOrEqual(0.05 + 1e-12);
    // 测点数 = 顶点 + 边 + 面（三角）
    const ref = r.reference.mesh;
    const expected = ref.vertices.size + buildEdgeMap(ref).size + ref.faces.size;
    expect(r.report.finalError.sampleCounts.ref).toBe(expected);
  });
});

describe('OBJ 往返与撤销：确认结果可重读、可回退', () => {
  it('确认替换后的候选导出 OBJ 再导入：面数与确认结果一致', () => {
    const ridge = makeRidgeSheet();
    const r = simplifyMesh(ridge.mesh, {
      lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.05, strategy: 'quadric',
    });
    const text = exportOBJ(r.candidate, 'lowpoly');
    const back = importOBJ(text);
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.mesh.faces.size).toBe(r.candidate.faces.size);
    expect(back.mesh.vertices.size).toBe(r.candidate.vertices.size);
    expect(validateMesh(back.mesh)).toEqual([]);
  });

  it('确认替换记入历史，撤销后回到原网格（面数/顶点数恢复）', () => {
    const ridge = makeRidgeSheet();
    const r = simplifyMesh(ridge.mesh, {
      lockedEdges: ridge.ridgeEdges, targetTriangles: 100, errorThreshold: 0.05, strategy: 'length',
    });
    const h = new History();
    h.push(ridge.mesh, { vertices: [], faces: [] }, '原始');
    // 模拟确认替换
    const confirmed = r.candidate;
    const snap = h.undo(snapshotOf(confirmed, { vertices: [], faces: [] }, '确认低模候选替换'))!;
    const restored = restoreSnapshot(snap);
    expect(restored.mesh.faces.size).toBe(ridge.mesh.faces.size);
    expect(restored.mesh.vertices.size).toBe(ridge.mesh.vertices.size);
  });
});

describe('两路策略成本差异（长度 vs quadric）', () => {
  it('rankEdges 在两策略下给出不同排序，但可试边集合一致', () => {
    const ridge = makeRidgeSheet();
    const ref = triangulateMesh(ridge.mesh).mesh;
    const rL = rankEdges(ref, ridge.ridgeEdges, 'length');
    const rQ = rankEdges(ref, ridge.ridgeEdges, 'quadric', initQuadrics(ref));
    const eligL = rL.filter((x) => x.eligible).map((x) => x.key).sort();
    const eligQ = rQ.filter((x) => x.eligible).map((x) => x.key).sort();
    expect(eligQ).toEqual(eligL);
    // 长度策略成本就是边长
    const first = rL.find((x) => x.eligible)!;
    const pa = ref.vertices.get(first.a)!.p;
    const pb = ref.vertices.get(first.b)!.p;
    expect(first.cost).toBeCloseTo(dist(pa, pb), 12);
    // 两策略首选边大概率不同（quadric 顾及原形）
    expect(rQ.find((x) => x.eligible)!.key).not.toBe(first.key);
  });
});
