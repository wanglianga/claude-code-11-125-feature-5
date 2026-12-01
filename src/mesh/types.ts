/**
 * 网格内核类型定义。
 *
 * 模型由「稳定身份的顶点」和「有向简单面环」组成：
 *  - 顶点有持久 id（number），身份不随坐标改变；
 *  - 面是有向的顶点 id 环（逆时针为正面），环内顶点不重复；
 *  - 拓扑约束：一条无向边最多被两个面引用；被两个面引用时方向必须相反；
 *    允许边界边（只被一个面引用）；不允许同一顶点处出现多个仅靠点接触的非流形扇区。
 *
 * 统一距离容差 EPS = 1e-6：平面性、自交、共面判断都用它；
 * 不做任何「近似相等自动合并顶点」的行为。
 */

export const EPS = 1e-6;
/** 面积容差：距离容差的平方，Newell 法向量模长的一半须大于它才算非零面积。 */
export const AREA_EPS = EPS * EPS;

export type VId = number;
export type FId = number;
export type Vec3 = [number, number, number];

export interface Vertex {
  id: VId;
  p: Vec3;
}

export interface Face {
  id: FId;
  /** 有向顶点环（逆时针为正面），长度 >= 3，无重复顶点。 */
  loop: VId[];
}

export interface Mesh {
  vertices: Map<VId, Vertex>;
  faces: Map<FId, Face>;
  nextVid: number;
  nextFid: number;
}

export function createMesh(): Mesh {
  return { vertices: new Map(), faces: new Map(), nextVid: 1, nextFid: 1 };
}

export function addVertex(m: Mesh, p: Vec3): VId {
  const id = m.nextVid++;
  m.vertices.set(id, { id, p: [p[0], p[1], p[2]] });
  return id;
}

export function addFace(m: Mesh, loop: VId[]): FId {
  const id = m.nextFid++;
  m.faces.set(id, { id, loop: [...loop] });
  return id;
}

/** 深拷贝网格（保留全部 id 与计数器），用于「候选网格」事务式修改。 */
export function cloneMesh(m: Mesh): Mesh {
  const c = createMesh();
  c.nextVid = m.nextVid;
  c.nextFid = m.nextFid;
  for (const [id, v] of m.vertices) c.vertices.set(id, { id, p: [...v.p] });
  for (const [id, f] of m.faces) c.faces.set(id, { id, loop: [...f.loop] });
  return c;
}

/** 序列化（IndexedDB / OBJ 导出前的通用快照）。 */
export function serializeMesh(m: Mesh): { nextVid: number; nextFid: number; vertices: Vertex[]; faces: Face[] } {
  return {
    nextVid: m.nextVid,
    nextFid: m.nextFid,
    vertices: [...m.vertices.values()].map((v) => ({ id: v.id, p: [...v.p] as Vec3 })),
    faces: [...m.faces.values()].map((f) => ({ id: f.id, loop: [...f.loop] })),
  };
}

export function deserializeMesh(s: { nextVid: number; nextFid: number; vertices: Vertex[]; faces: Face[] }): Mesh {
  const m = createMesh();
  m.nextVid = s.nextVid;
  m.nextFid = s.nextFid;
  for (const v of s.vertices) m.vertices.set(v.id, { id: v.id, p: [...v.p] as Vec3 });
  for (const f of s.faces) m.faces.set(f.id, { id: f.id, loop: [...f.loop] });
  return m;
}

// ---------- 向量工具 ----------

export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: Vec3): Vec3 => {
  const l = len(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
export const dist = (a: Vec3, b: Vec3): number => len(sub(a, b));

/** Newell 法计算面环法向量（模长 = 2 倍面积），对非平面多边形也给出最佳拟合法向。 */
export function newellNormal(pts: Vec3[]): Vec3 {
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    nx += (a[1] - b[1]) * (a[2] + b[2]);
    ny += (a[2] - b[2]) * (a[0] + b[0]);
    nz += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return [nx, ny, nz];
}

export function centroid(pts: Vec3[]): Vec3 {
  let x = 0, y = 0, z = 0;
  for (const p of pts) { x += p[0]; y += p[1]; z += p[2]; }
  const n = pts.length || 1;
  return [x / n, y / n, z / n];
}

export function facePoints(m: Mesh, f: Face): Vec3[] {
  return f.loop.map((id) => {
    const v = m.vertices.get(id);
    if (!v) throw new Error(`面 ${f.id} 引用了不存在的顶点 ${id}`);
    return v.p;
  });
}
