import { describe, expect, it } from 'vitest';
import { makeBox, makeRidgeSheet, makeSubdividedBox, makeTray } from '../src/mesh/templates';
import { Mesh, addFace, addVertex, createMesh, dot, facePoints, newellNormal, norm } from '../src/mesh/types';
import { buildEdgeMap } from '../src/mesh/validate';
import { triangleCountOf, triangulateMesh } from '../src/mesh/triangulate';
import { validateMesh } from '../src/mesh/validate';

describe('多边面合法三角化', () => {
  it('方盒：6 四边面 → 12 三角，顶点集合不变，整网仍合法', () => {
    const m = makeBox();
    const t = triangulateMesh(m);
    expect(t.mesh.faces.size).toBe(12);
    expect(t.mesh.vertices.size).toBe(8);
    expect(triangleCountOf(m)).toBe(12);
    expect(validateMesh(t.mesh)).toEqual([]);
    for (const f of t.mesh.faces.values()) expect(f.loop.length).toBe(3);
  });

  it('原网格不被修改（面数、面环保持）', () => {
    const m = makeBox();
    triangulateMesh(m);
    expect(m.faces.size).toBe(6);
    for (const f of m.faces.values()) expect(f.loop.length).toBe(4);
  });

  it('每个三角面朝向与原面 Newell 法向同侧', () => {
    const m = makeBox();
    const t = triangulateMesh(m);
    for (const [fid, srcId] of t.faceSource) {
      const tri = t.mesh.faces.get(fid)!;
      const src = m.faces.get(srcId)!;
      const nTri = norm(newellNormal(facePoints(t.mesh, tri)));
      const nSrc = norm(newellNormal(facePoints(m, src)));
      expect(dot(nTri, nSrc)).toBeGreaterThan(0.999);
    }
  });

  it('faceSource/sourceFaces 双向映射完整：每个原面拆成 n-2 个三角', () => {
    const m = makeSubdividedBox(3);
    const t = triangulateMesh(m);
    let mapped = 0;
    for (const f of m.faces.values()) {
      const kids = t.sourceFaces.get(f.id)!;
      expect(kids.length).toBe(f.loop.length - 2);
      for (const kid of kids) {
        expect(t.faceSource.get(kid)).toBe(f.id);
        mapped++;
      }
    }
    expect(mapped).toBe(t.mesh.faces.size);
  });

  it('开口托盘：三角化后边界边数量与原网格一致（开口轮廓保留）', () => {
    const m = makeTray();
    const before = [...buildEdgeMap(m).values()].filter((e) => e.uses.length === 1).length;
    const t = triangulateMesh(m);
    const after = [...buildEdgeMap(t.mesh).values()].filter((e) => e.uses.length === 1).length;
    expect(after).toBe(before);
    expect(after).toBe(4);
  });

  it('平面五边形 → 3 个三角且铺满原环（顶点集合不变）', () => {
    const m = createMesh();
    const pts: [number, number, number][] = [[0, 0, 0], [2, 0, 0], [2.5, 1, 0], [1, 2, 0], [-0.5, 1, 0]];
    const ids = pts.map((p) => addVertex(m, p));
    addFace(m, ids);
    const t = triangulateMesh(m);
    expect(t.mesh.faces.size).toBe(3);
    expect(t.mesh.vertices.size).toBe(5);
    expect(validateMesh(t.mesh)).toEqual([]);
    // 所有三角顶点都来自原环
    for (const f of t.mesh.faces.values()) {
      for (const v of f.loop) expect(ids).toContain(v);
    }
  });

  it('尖脊开口板：三角化合法，孔洞 4 条边界边全部保留', () => {
    const ridge = makeRidgeSheet();
    const t = triangulateMesh(ridge.mesh);
    expect(validateMesh(t.mesh)).toEqual([]);
    expect(t.mesh.faces.size).toBe(triangleCountOf(ridge.mesh));
    const edges = buildEdgeMap(t.mesh);
    for (const key of ridge.holeBoundaryKeys) {
      const e = edges.get(key);
      expect(e).toBeDefined();
      expect(e!.uses.length).toBe(1);
    }
  });

  it('细分方盒 2×2：24 四边面 → 48 三角，无新增顶点', () => {
    const m = makeSubdividedBox(2);
    const t = triangulateMesh(m);
    expect(t.mesh.faces.size).toBe(48);
    expect(t.mesh.vertices.size).toBe(m.vertices.size);
    expect(validateMesh(t.mesh)).toEqual([]);
  });

  it('已是三角网格的输入：面数与几何保持不变', () => {
    const m: Mesh = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [0, 1, 0]);
    addFace(m, [a, b, c]);
    const t = triangulateMesh(m);
    expect(t.mesh.faces.size).toBe(1);
    expect(t.mesh.faces.values().next().value!.loop).toEqual([a, b, c]);
  });
});
