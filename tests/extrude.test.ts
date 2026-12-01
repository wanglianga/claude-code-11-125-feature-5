import { describe, expect, it } from 'vitest';
import { makeSubdividedBox } from '../src/mesh/templates';
import { Mesh, facePoints, newellNormal, norm } from '../src/mesh/types';
import { buildEdgeMap, validateMesh } from '../src/mesh/validate';
import { checkExtrudeSelection, extrudeFaces } from '../src/mesh/ops';
import { exportOBJ, importOBJ } from '../src/mesh/obj';

/** 找出法向为 +y 的面（细分方盒顶面面片）。 */
function topFaces(m: Mesh): number[] {
  const out: number[] = [];
  for (const f of m.faces.values()) {
    const n = norm(newellNormal(facePoints(m, f)));
    if (n[1] > 0.99) out.push(f.id);
  }
  return out;
}

/** 在 faces 中找一对共享一条边的相邻面。 */
function adjacentPair(m: Mesh, faces: number[]): [number, number] {
  for (let i = 0; i < faces.length; i++) {
    for (let j = i + 1; j < faces.length; j++) {
      const a = new Set(m.faces.get(faces[i])!.loop);
      const b = m.faces.get(faces[j])!.loop;
      const shared = b.filter((v) => a.has(v));
      if (shared.length === 2) return [faces[i], faces[j]];
    }
  }
  throw new Error('no adjacent pair');
}

function edgeUseCount(m: Mesh, a: number, b: number): number {
  const key = a < b ? `${a}_${b}` : `${b}_${a}`;
  return buildEdgeMap(m).get(key)?.uses.length ?? 0;
}

describe('挤出选区校验', () => {
  it('空选区 / 零位移 / 不连通 / 不共面都被拒绝且可定位', () => {
    const m = makeSubdividedBox(2);
    const tops = topFaces(m);
    expect(extrudeFaces(m, { faceIds: [], distance: 0.5 }).ok).toBe(false);
    expect(extrudeFaces(m, { faceIds: [tops[0]], distance: 0 }).ok).toBe(false);

    // 不共面：顶面 + 与其相邻的侧面
    const topLoop = new Set(m.faces.get(tops[0])!.loop);
    const side = [...m.faces.values()].find((f) => {
      const n = norm(newellNormal(facePoints(m, f)));
      return Math.abs(n[0]) > 0.99 && f.loop.filter((v) => topLoop.has(v)).length === 2;
    })!;
    const r1 = extrudeFaces(m, { faceIds: [tops[0], side.id], distance: 0.5 });
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.issues.some((i) => i.code === 'NON_PLANAR')).toBe(true);

    // 不连通：顶面两个互不相邻的面（2×2 顶面的对角，仅共享中心顶点，无共享边）
    const diag = tops.filter((f) => {
      if (f === tops[0]) return false;
      const a = new Set(m.faces.get(tops[0])!.loop);
      const shared = m.faces.get(f)!.loop.filter((v) => a.has(v)).length;
      return shared < 2;
    });
    expect(diag.length).toBe(1);
    const r2 = extrudeFaces(m, { faceIds: [tops[0], diag[0]], distance: 0.5 });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.issues[0].message).toContain('不连通');
  });

  it('相邻共面面片选区通过校验，法向为 +y', () => {
    const m = makeSubdividedBox(2);
    const [f1, f2] = adjacentPair(m, topFaces(m));
    const chk = checkExtrudeSelection(m, [f1, f2]);
    expect(chk.ok).toBe(true);
    if (chk.ok) expect(chk.normal[1]).toBeCloseTo(1, 6);
  });
});

describe('挤出：相邻共面面片，内部共享边不生侧壁', () => {
  it('2 面片选区挤出：6 条边界边→6 面侧壁，内部共享边仍只接 2 面', () => {
    const m = makeSubdividedBox(2);
    const pair = adjacentPair(m, topFaces(m));
    // 选区内部共享边的两个端点
    const sharedVerts = m.faces.get(pair[1])!.loop.filter((v) => m.faces.get(pair[0])!.loop.includes(v));
    expect(sharedVerts.length).toBe(2);

    const r = extrudeFaces(m, { faceIds: pair, distance: 0.5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // 24 原面 + 6 侧壁 = 30；选区 2 面仍是顶面（被替换而非新增）
    expect(r.mesh.faces.size).toBe(30);
    // 6 个区域顶点全部被非选区面引用 → 复制 6 个
    expect(r.mesh.vertices.size).toBe(26 + 6);
    expect(validateMesh(r.mesh)).toEqual([]);
    // 日志记录了邻接重建工作量
    expect(r.log.edgesRebuilt).toBeGreaterThan(0);
    expect(r.log.detail).toContain('侧壁 6 面');

    // 内部共享边：原边不再被任何面引用（两个引用面都已抬升为顶面）
    const [a, b] = sharedVerts;
    expect(edgeUseCount(r.mesh, a, b)).toBe(0);
    // 内部共享边的抬升副本只接 2 个面（两个新顶面），其上没有侧壁
    const dup = (v: number): number => {
      const p = r.mesh.vertices.get(v)!.p;
      for (const [vid, vv] of r.mesh.vertices) {
        if (vid !== v && Math.abs(vv.p[0] - p[0]) < 1e-9 && Math.abs(vv.p[2] - p[2]) < 1e-9 && Math.abs(vv.p[1] - p[1] - 0.5) < 1e-9) {
          return vid;
        }
      }
      throw new Error(`顶点 ${v} 的抬升副本不存在`);
    };
    expect(edgeUseCount(r.mesh, dup(a), dup(b))).toBe(2);
    // 侧壁总数 6 = 选区边界边数，没有多出的内部隔墙
    expect(r.mesh.faces.size).toBe(30);
    // 新顶面被选中
    expect(r.newSelection.faces.sort()).toEqual(pair.slice().sort());
  });

  it('反复邻选并挤出：第二次挤出仍合法且无内部隔墙', () => {
    let m = makeSubdividedBox(2);
    const pair = adjacentPair(m, topFaces(m));
    const r1 = extrudeFaces(m, { faceIds: pair, distance: 0.5 });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    m = r1.mesh;
    // 第二次：对刚挤出的两个顶面再次挤出
    const r2 = extrudeFaces(m, { faceIds: r1.newSelection.faces, distance: 0.25 });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.mesh.faces.size).toBe(36); // 30 + 6
    expect(validateMesh(r2.mesh)).toEqual([]);
    // 中间共享边（两次挤出之间的棱）不得生出侧壁：每条边最多 2 面
    for (const e of buildEdgeMap(r2.mesh).values()) {
      expect(e.uses.length).toBeLessThanOrEqual(2);
    }
  });

  it('带孔选区（3×3 顶面选周围 8 片）：外轮廓 12 + 孔洞 4 = 16 面侧壁', () => {
    const m = makeSubdividedBox(3);
    const tops = topFaces(m);
    expect(tops.length).toBe(9);
    // 中心面：质心 x,z 都接近 0
    const center = tops.find((fid) => {
      const pts = facePoints(m, m.faces.get(fid)!);
      const cx = pts.reduce((s, p) => s + p[0], 0) / 4;
      const cz = pts.reduce((s, p) => s + p[2], 0) / 4;
      return Math.abs(cx) < 1e-9 && Math.abs(cz) < 1e-9;
    })!;
    const ring = tops.filter((f) => f !== center);
    expect(ring.length).toBe(8);
    const r = extrudeFaces(m, { faceIds: ring, distance: 0.3 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mesh.faces.size).toBe(54 + 16);
    expect(validateMesh(r.mesh)).toEqual([]);
    expect(r.log.detail).toContain('侧壁 16 面');
  });

  it('负距离挤出（向下）也保持朝向一致、网格合法', () => {
    const m = makeSubdividedBox(2);
    const pair = adjacentPair(m, topFaces(m));
    const r = extrudeFaces(m, { faceIds: pair, distance: -0.2 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateMesh(r.mesh)).toEqual([]);
  });

  it('挤出结果导出 OBJ 再导入：坐标与邻接核对一致，中间共享边无侧壁', () => {
    const m = makeSubdividedBox(2);
    const pair = adjacentPair(m, topFaces(m));
    const r = extrudeFaces(m, { faceIds: pair, distance: 0.5 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const text = exportOBJ(r.mesh, 'extruded');
    const back = importOBJ(text);
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    expect(back.mesh.vertices.size).toBe(r.mesh.vertices.size);
    expect(back.mesh.faces.size).toBe(r.mesh.faces.size);
    // 邻接一致：边数、边界边数相同
    const stat = (mm: Mesh) => {
      const es = buildEdgeMap(mm);
      let b = 0;
      for (const e of es.values()) if (e.uses.length === 1) b++;
      return { e: es.size, b };
    };
    expect(stat(back.mesh)).toEqual(stat(r.mesh));
    // 坐标一致（逐顶点按导出顺序）
    const a = [...r.mesh.vertices.values()].map((v) => v.p);
    const b2 = [...back.mesh.vertices.values()].map((v) => v.p);
    for (let i = 0; i < a.length; i++) {
      for (let k = 0; k < 3; k++) expect(Math.abs(a[i][k] - b2[i][k])).toBeLessThan(1e-9);
    }
  });
});
