import { describe, expect, it } from 'vitest';
import { makeBox, makeSubdividedBox } from '../src/mesh/templates';
import { moveVertex } from '../src/mesh/ops';
import { validateMesh } from '../src/mesh/validate';
import { History, restoreSnapshot, snapshotOf } from '../src/mesh/history';
import { extrudeFaces } from '../src/mesh/ops';
import { facePoints, newellNormal, norm } from '../src/mesh/types';

describe('移动顶点（候选网格校验，失败保持旧模型）', () => {
  it('合法移动（面内移动细分方盒顶面中心顶点）：提交后网格仍合法', () => {
    const m = makeSubdividedBox(2);
    // 顶面中心顶点 (0, 0.5, 0) 被 4 个共面顶面片共享，面内移动不破坏平面性
    const center = [...m.vertices.values()].find(
      (v) => Math.abs(v.p[0]) < 1e-12 && Math.abs(v.p[1] - 0.5) < 1e-12 && Math.abs(v.p[2]) < 1e-12,
    )!;
    const r = moveVertex(m, center.id, [0.1, 0.5, 0.1]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateMesh(r.mesh)).toEqual([]);
    expect(r.newSelection.vertices).toEqual([center.id]);
    expect(r.mesh.vertices.get(center.id)!.p).toEqual([0.1, 0.5, 0.1]);
    // 原网格未被改动
    expect(m.vertices.get(center.id)!.p).toEqual([0, 0.5, 0]);
  });

  it('拖出非平面四边面：拒绝并定位到面与顶点，旧模型不变', () => {
    const m = makeBox();
    // 顶点 7 是 +y 顶面角点，沿 z 大幅移动使顶面四边形非平面
    const before = m.vertices.get(7)!.p.slice();
    const r = moveVertex(m, 7, [before[0], before[1], before[2] + 0.4]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const np = r.issues.find((i) => i.code === 'NON_PLANAR');
    expect(np).toBeDefined();
    expect(np!.faceId).toBeDefined();
    expect(np!.vertexId).toBe(7);
    expect(m.vertices.get(7)!.p).toEqual(before); // 旧模型保持
  });

  it('把顶点拖到与相邻顶点重合导致面退化：拒绝，旧模型不变', () => {
    const m = makeBox();
    // 顶点 1 = (-h,-h,-h)，移到顶点 2 的位置使底面三角形化
    const p2 = m.vertices.get(2)!.p;
    const r = moveVertex(m, 1, [p2[0], p2[1], p2[2]]);
    expect(r.ok).toBe(false);
  });

  it('目标坐标含非有限数：拒绝', () => {
    const m = makeBox();
    expect(moveVertex(m, 1, [NaN, 0, 0]).ok).toBe(false);
    expect(moveVertex(m, 1, [Infinity, 0, 0]).ok).toBe(false);
  });
});

describe('撤销/重做：恢复拓扑与选择', () => {
  it('挤出后撤销回到原拓扑与原选择', () => {
    const m0 = makeSubdividedBox(2);
    const sel0 = { vertices: [], faces: [1, 2] };
    const h = new History();
    h.push(m0, sel0, '初始');

    const tops = [...m0.faces.values()]
      .filter((f) => norm(newellNormal(facePoints(m0, f)))[1] > 0.99)
      .map((f) => f.id);
    const r = extrudeFaces(m0, { faceIds: [tops[0]], distance: 0.5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;

    const snap = h.undo(snapshotOf(r.mesh, r.newSelection, '挤出'))!;
    const restored = restoreSnapshot(snap);
    expect(restored.mesh.faces.size).toBe(m0.faces.size);
    expect(restored.mesh.vertices.size).toBe(m0.vertices.size);
    expect(restored.selection).toEqual(sel0);
    expect(validateMesh(restored.mesh)).toEqual([]);

    // 重做
    const snap2 = h.redo(snapshotOf(restored.mesh, restored.selection, '初始'))!;
    const redone = restoreSnapshot(snap2);
    expect(redone.mesh.faces.size).toBe(r.mesh.faces.size);
  });
});
