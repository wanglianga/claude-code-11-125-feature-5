import { describe, expect, it } from 'vitest';
import { makeBox, makeSubdividedBox, makeTray } from '../src/mesh/templates';
import { addFace, addVertex, createMesh, validateMeshOk } from './helpers';
import { validateMesh } from '../src/mesh/validate';

describe('模板网格均为合法流形', () => {
  it('方盒：8 顶点 6 面，无校验问题', () => {
    const m = makeBox();
    expect(m.vertices.size).toBe(8);
    expect(m.faces.size).toBe(6);
    expect(validateMesh(m)).toEqual([]);
  });
  it('开口托盘：5 面，顶缘为边界，无校验问题', () => {
    const m = makeTray();
    expect(m.faces.size).toBe(5);
    expect(validateMesh(m)).toEqual([]);
  });
  it('细分方盒 2×2：26 顶点 24 面，棱顶点被共享', () => {
    const m = makeSubdividedBox(2);
    // 8 角 + 12 棱中点 + 6 面心 = 26
    expect(m.vertices.size).toBe(26);
    expect(m.faces.size).toBe(24);
    expect(validateMesh(m)).toEqual([]);
  });
  it('细分方盒 3×3：56 顶点 54 面', () => {
    const m = makeSubdividedBox(3);
    expect(m.vertices.size).toBe(56);
    expect(m.faces.size).toBe(54);
    expect(validateMesh(m)).toEqual([]);
  });
});

describe('面级几何校验', () => {
  it('非平面四边面：报 NON_PLANAR 并定位到顶点', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [1, 1, 0.5]); // 拽出平面
    const d = addVertex(m, [0, 1, 0]);
    const f = addFace(m, [a, b, c, d]);
    const issues = validateMesh(m);
    const np = issues.find((i) => i.code === 'NON_PLANAR');
    expect(np).toBeDefined();
    expect(np!.faceId).toBe(f);
    expect(np!.vertexId).toBeDefined(); // 定位到某个偏离顶点
    expect(np!.message).toContain('非平面');
  });
  it('自交（蝴蝶结）四边面：报 SELF_INTERSECT', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 1, 0]);
    const c = addVertex(m, [1, 0, 0]);
    const d = addVertex(m, [0, 1, 0]);
    addFace(m, [a, b, d, c]); // a->b->d->c 交叉
    const issues = validateMesh(m);
    expect(issues.some((i) => i.code === 'SELF_INTERSECT')).toBe(true);
  });
  it('零面积面：报 ZERO_AREA', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [2, 0, 0]);
    addFace(m, [a, b, c]);
    expect(validateMesh(m).some((i) => i.code === 'ZERO_AREA')).toBe(true);
  });
  it('环内重复顶点：报 LOOP_REPEAT_VERTEX', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [0, 1, 0]);
    addFace(m, [a, b, c, a]);
    expect(validateMesh(m).some((i) => i.code === 'LOOP_REPEAT_VERTEX')).toBe(true);
  });
});

describe('流形校验', () => {
  it('三面共边：报 EDGE_MULTI_FACE 并列出面', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [0, 1, 0]);
    const d = addVertex(m, [0, 0, 1]);
    const e = addVertex(m, [0, -1, -1]);
    addFace(m, [a, b, c]);
    addFace(m, [b, a, d]);
    const f3 = addFace(m, [a, b, e]); // 第三个面共用边 (a,b)
    const issues = validateMesh(m);
    const em = issues.find((i) => i.code === 'EDGE_MULTI_FACE');
    expect(em).toBeDefined();
    expect(em!.message).toContain('3 个面');
    expect(em!.message).toContain(`${f3}`);
  });
  it('两面共边同向：报 EDGE_SAME_DIR', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [0, 1, 0]);
    const d = addVertex(m, [1, -1, 0]);
    addFace(m, [a, b, c]);
    addFace(m, [a, b, d]); // 与上一面同向使用边 a->b
    expect(validateMesh(m).some((i) => i.code === 'EDGE_SAME_DIR')).toBe(true);
  });
  it('顶点处两个仅靠点接触的扇区：报 VERTEX_LINK_SPLIT', () => {
    const m = createMesh();
    const o = addVertex(m, [0, 0, 0]);
    const a = addVertex(m, [1, 0, 0]);
    const b = addVertex(m, [0, 1, 0]);
    const c = addVertex(m, [-1, 0, 0]);
    const d = addVertex(m, [0, -1, 0]);
    addFace(m, [o, a, b]);
    addFace(m, [o, c, d]); // 与上一面仅共享顶点 o
    const issues = validateMesh(m);
    const vs = issues.find((i) => i.code === 'VERTEX_LINK_SPLIT');
    expect(vs).toBeDefined();
    expect(vs!.vertexId).toBe(o);
  });
  it('边界边（只接一个面）是允许的', () => {
    const m = createMesh();
    const a = addVertex(m, [0, 0, 0]);
    const b = addVertex(m, [1, 0, 0]);
    const c = addVertex(m, [0, 1, 0]);
    addFace(m, [a, b, c]);
    expect(validateMesh(m)).toEqual([]);
  });
});

describe('容差行为', () => {
  it('1e-6 以内的平面偏差通过，超过则失败', () => {
    const mk = (dy: number) => {
      const m = createMesh();
      const a = addVertex(m, [0, 0, 0]);
      const b = addVertex(m, [1, 0, 0]);
      const c = addVertex(m, [1, 1, dy]);
      const d = addVertex(m, [0, 1, 0]);
      addFace(m, [a, b, c, d]);
      return m;
    };
    expect(validateMeshOk(mk(5e-7))).toBe(true);
    expect(validateMeshOk(mk(5e-6))).toBe(false);
  });
});
