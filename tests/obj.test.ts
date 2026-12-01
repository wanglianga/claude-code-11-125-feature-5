import { describe, expect, it } from 'vitest';
import { makeBox, makeTray } from '../src/mesh/templates';
import { exportOBJ, importOBJ } from '../src/mesh/obj';
import { buildEdgeMap, validateMesh } from '../src/mesh/validate';

describe('OBJ 导出→重读（重新分配身份，核坐标与邻接）', () => {
  it('方盒往返：几何一致、id 重新分配、邻接一致', () => {
    const m = makeBox();
    const text = exportOBJ(m, 'box');
    expect(text).toContain('v ');
    expect(text).toContain('f 1 4 3 2');
    const r = importOBJ(text);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.mesh.vertices.size).toBe(8);
    expect(r.mesh.faces.size).toBe(6);
    // 坐标一致
    const a = [...m.vertices.values()].map((v) => v.p);
    const b = [...r.mesh.vertices.values()].map((v) => v.p);
    for (let i = 0; i < 8; i++) for (let k = 0; k < 3; k++) expect(Math.abs(a[i][k] - b[i][k])).toBeLessThan(1e-9);
    // 邻接一致：边数相同（盒 18 条无向边，无边界）
    const ea = buildEdgeMap(m), eb = buildEdgeMap(r.mesh);
    expect(eb.size).toBe(ea.size);
    expect([...eb.values()].every((e) => e.uses.length === 2)).toBe(true);
  });

  it('开口托盘往返：边界边保留', () => {
    const m = makeTray();
    const r = importOBJ(exportOBJ(m, 'tray'));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const boundary = [...buildEdgeMap(r.mesh).values()].filter((e) => e.uses.length === 1);
    expect(boundary.length).toBe(4); // 托盘顶缘 4 条边界边
  });
});

describe('OBJ 导入错误定位', () => {
  it('三面共边：报 EDGE_MULTI_FACE 并附源行号', () => {
    const text = [
      'v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'v 0 0 1', 'v 0 -1 -1',
      'f 1 2 3', 'f 2 1 4', 'f 1 2 5',
    ].join('\n');
    const r = importOBJ(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const em = r.issues.find((i) => i.code === 'EDGE_MULTI_FACE');
    expect(em).toBeDefined();
    expect(em!.message).toContain('3 个面');
    expect(em!.message).toContain('第 6、7、8 行');
  });

  it('非平面四边面：报 NON_PLANAR 并给出行号与顶点', () => {
    const text = [
      'v 0 0 0', 'v 1 0 0', 'v 1 1 0.5', 'v 0 1 0',
      'f 1 2 3 4',
    ].join('\n');
    const r = importOBJ(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const np = r.issues.find((i) => i.code === 'NON_PLANAR');
    expect(np).toBeDefined();
    expect(np!.message).toContain('第 5 行');
  });

  it('自交面：报 SELF_INTERSECT 并给出行号', () => {
    const text = [
      'v 0 0 0', 'v 1 1 0', 'v 0 1 0', 'v 1 0 0',
      'f 1 2 3 4',
    ].join('\n');
    const r = importOBJ(text);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.issues.some((i) => i.code === 'SELF_INTERSECT' && i.message.includes('第 5 行'))).toBe(true);
  });

  it('非法坐标 / 索引越界 / 重复顶点：逐行定位', () => {
    expect(importOBJ('v a b c\nf 1 1 1').ok).toBe(false);
    const r1 = importOBJ('v 0 0 0\nv 1 0 0\nf 1 2 9');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.issues[0].message).toContain('第 3 行');
    const r2 = importOBJ('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3 2');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.issues[0].message).toContain('重复');
  });

  it('负索引与斜杠索引可解析', () => {
    const text = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf -3 -2 -1';
    const r = importOBJ(text);
    expect(r.ok).toBe(true);
    const text2 = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1/1/1 2/2/2 3/3/3';
    expect(importOBJ(text2).ok).toBe(true);
  });

  it('空文件与无面文件给出明确原因', () => {
    const r1 = importOBJ('# nothing');
    expect(r1.ok).toBe(false);
    const r2 = importOBJ('v 0 0 0\nv 1 0 0\nv 0 1 0');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.issues[0].message).toContain('没有 f 面数据');
  });

  it('导入的合法网格通过全部整网校验', () => {
    const m = makeBox();
    const r = importOBJ(exportOBJ(m));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(validateMesh(r.mesh)).toEqual([]);
  });
});
