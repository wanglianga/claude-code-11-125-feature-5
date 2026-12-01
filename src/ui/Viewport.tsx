/**
 * WebGL 视口（three.js）：旋转/缩放/平移视角，点选顶点、面或边。
 * 每次 mesh/selection/叠加层变化时从内核数据重建显示对象；
 * 邻接边线从面环重建，边界边（只接一个面）以青色高亮。
 *
 * 简化相关能力：
 *  - edge 模式下射线拾取无向边（LineSegments，按段索引反查端点）；
 *  - edgeMarkers 叠加锁边（金）/候选边（琥珀）/拒绝边（红）；
 *  - pointMarkers 叠加误差测点（品红）；
 *  - CameraSync 让「参照 | 候选」并排视口在交互结束后互相同位。
 */
import { useEffect, useRef } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Mesh, Vec3 } from '../mesh/types';
import { Selection } from '../mesh/history';
import { buildEdgeMap, edgeKey } from '../mesh/validate';

export type PickMode = 'vertex' | 'face' | 'edge';

export interface EdgeMarker {
  a: number;
  b: number;
  color: string;
}

export interface PointMarker {
  p: Vec3;
  color: string;
}

/** 并排视口的视角同步器：任一视口交互结束后广播位姿，其余视口跟随。 */
export class CameraSync {
  private listeners = new Set<(pose: { position: Vec3; target: Vec3 }) => void>();
  emit(pose: { position: Vec3; target: Vec3 }): void {
    for (const cb of this.listeners) cb(pose);
  }
  subscribe(cb: (pose: { position: Vec3; target: Vec3 }) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

interface ViewportProps {
  mesh: Mesh;
  selection: Selection;
  mode: PickMode;
  fitSignal: number;
  onPick: (kind: PickMode, id: number | [number, number], additive: boolean) => void;
  onClearSelection: () => void;
  edgeMarkers?: EdgeMarker[];
  pointMarkers?: PointMarker[];
  cameraSync?: CameraSync;
  title?: string;
}

const COL_FACE = new THREE.Color('#7d88a3');
const COL_FACE_SEL = new THREE.Color('#f59e0b');
const COL_EDGE = new THREE.Color('#2b3245');
const COL_EDGE_BOUNDARY = new THREE.Color('#22d3ee');
const COL_VTX = new THREE.Color('#e8ecf5');
const COL_VTX_SEL = new THREE.Color('#ffb020');

/** 把面环投影到 2D（丢延伸最小轴）并用 earcut 三角化，返回三角形顶点索引。 */
function triangulate(loop: THREE.Vector3[]): number[] {
  const ext = [0, 1, 2].map((k) => {
    let mn = Infinity, mx = -Infinity;
    for (const p of loop) {
      const c = k === 0 ? p.x : k === 1 ? p.y : p.z;
      mn = Math.min(mn, c);
      mx = Math.max(mx, c);
    }
    return mx - mn;
  });
  const drop = ext[0] <= ext[1] && ext[0] <= ext[2] ? 0 : ext[1] <= ext[2] ? 1 : 2;
  const pts2 = loop.map((p) => new THREE.Vector2(drop === 0 ? p.y : p.x, drop === 2 ? p.y : p.z));
  return THREE.ShapeUtils.triangulateShape(pts2, []).flat();
}

export function Viewport({
  mesh,
  selection,
  mode,
  fitSignal,
  onPick,
  onClearSelection,
  edgeMarkers,
  pointMarkers,
  cameraSync,
  title,
}: ViewportProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const controlsRef = useRef<OrbitControls | null>(null);
  const faceGroupRef = useRef<THREE.Group | null>(null);
  const pointsRef = useRef<THREE.Points | null>(null);
  const pickEdgesRef = useRef<THREE.LineSegments | null>(null);
  const vidListRef = useRef<number[]>([]);
  const edgeListRef = useRef<[number, number][]>([]);
  const raycasterRef = useRef(new THREE.Raycaster());
  const meshRef = useRef(mesh);
  meshRef.current = mesh;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onClearRef = useRef(onClearSelection);
  onClearRef.current = onClearSelection;

  // 初始化场景（一次）
  useEffect(() => {
    const mount = mountRef.current!;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color('#161a24');
    const camera = new THREE.PerspectiveCamera(50, 1, 0.01, 100);
    camera.position.set(2.2, 1.6, 2.2);
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    mount.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;

    scene.add(new THREE.AmbientLight(0xffffff, 0.55));
    const dir = new THREE.DirectionalLight(0xffffff, 1.4);
    dir.position.set(3, 5, 4);
    scene.add(dir);
    const dir2 = new THREE.DirectionalLight(0x8899ff, 0.5);
    dir2.position.set(-3, -2, -4);
    scene.add(dir2);
    const grid = new THREE.GridHelper(4, 16, 0x39415a, 0x262c3d);
    grid.position.y = -0.75;
    scene.add(grid);
    scene.add(new THREE.AxesHelper(0.6));

    const faceGroup = new THREE.Group();
    scene.add(faceGroup);

    sceneRef.current = scene;
    cameraRef.current = camera;
    controlsRef.current = controls;
    faceGroupRef.current = faceGroup;

    // 自适应尺寸
    const resize = () => {
      const w = mount.clientWidth, h = mount.clientHeight;
      if (w === 0 || h === 0) return;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(mount);
    resize();

    // 渲染循环
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      controls.update();
      renderer.render(scene, camera);
    };
    tick();

    // 点选（区分拖拽与点击）
    let downPos: [number, number] | null = null;
    const onDown = (e: PointerEvent) => { downPos = [e.clientX, e.clientY]; };
    const onUp = (e: PointerEvent) => {
      if (!downPos) return;
      const moved = Math.hypot(e.clientX - downPos[0], e.clientY - downPos[1]);
      downPos = null;
      if (moved > 5) return; // 视为旋转拖拽
      const rect = renderer.domElement.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((e.clientX - rect.left) / rect.width) * 2 - 1,
        -((e.clientY - rect.top) / rect.height) * 2 + 1,
      );
      const ray = raycasterRef.current;
      ray.setFromCamera(ndc, camera);
      ray.params.Points = { threshold: 0.045 };
      ray.params.Line = { threshold: 0.06 };
      const additive = e.shiftKey || e.ctrlKey || e.metaKey;
      if (modeRef.current === 'vertex') {
        const pts = pointsRef.current;
        if (pts) {
          const hits = ray.intersectObject(pts);
          if (hits.length > 0 && hits[0].index !== undefined) {
            const vid = vidListRef.current[hits[0].index];
            if (vid !== undefined) { onPickRef.current('vertex', vid, additive); return; }
          }
        }
        onClearRef.current();
      } else if (modeRef.current === 'edge') {
        const lines = pickEdgesRef.current;
        if (lines) {
          const hits = ray.intersectObject(lines);
          if (hits.length > 0 && hits[0].index !== undefined) {
            const seg = Math.floor(hits[0].index / 2);
            const pair = edgeListRef.current[seg];
            if (pair) { onPickRef.current('edge', pair, additive); return; }
          }
        }
        onClearRef.current();
      } else {
        const hits = ray.intersectObjects(faceGroup.children, false);
        if (hits.length > 0) {
          const fid = (hits[0].object as THREE.Mesh).userData.faceId as number;
          onPickRef.current('face', fid, additive);
          return;
        }
        onClearRef.current();
      }
    };
    renderer.domElement.addEventListener('pointerdown', onDown);
    renderer.domElement.addEventListener('pointerup', onUp);

    // 视角同步：交互结束广播；收到他人广播后跟随
    const onEnd = () => {
      cameraSync?.emit({
        position: [camera.position.x, camera.position.y, camera.position.z],
        target: [controls.target.x, controls.target.y, controls.target.z],
      });
    };
    controls.addEventListener('end', onEnd);
    const unsub = cameraSync?.subscribe((pose) => {
      camera.position.set(...pose.position);
      controls.target.set(...pose.target);
      controls.update();
    });

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('pointerdown', onDown);
      renderer.domElement.removeEventListener('pointerup', onUp);
      controls.removeEventListener('end', onEnd);
      unsub?.();
      controls.dispose();
      renderer.dispose();
      mount.removeChild(renderer.domElement);
    };
  }, [cameraSync]);

  // 视角适配
  useEffect(() => {
    const camera = cameraRef.current;
    const controls = controlsRef.current;
    if (!camera || !controls) return;
    const m = meshRef.current;
    const box = new THREE.Box3();
    for (const v of m.vertices.values()) box.expandByPoint(new THREE.Vector3(...v.p));
    if (box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.3);
    controls.target.copy(center);
    camera.position.copy(center).add(new THREE.Vector3(1, 0.75, 1).normalize().multiplyScalar(radius * 2.6));
    camera.near = radius / 100;
    camera.far = radius * 100;
    camera.updateProjectionMatrix();
    controls.update();
  }, [fitSignal]);

  // 网格/选择/叠加层变化时重建显示对象
  useEffect(() => {
    const scene = sceneRef.current;
    const faceGroup = faceGroupRef.current;
    if (!scene || !faceGroup) return;

    // 清理旧对象
    faceGroup.clear();
    if (pointsRef.current) {
      scene.remove(pointsRef.current);
      pointsRef.current.geometry.dispose();
      (pointsRef.current.material as THREE.Material).dispose();
      pointsRef.current = null;
    }
    const oldEdges = scene.getObjectByName('edges');
    if (oldEdges) {
      scene.remove(oldEdges);
      oldEdges.traverse((o) => {
        if (o instanceof THREE.LineSegments) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
    }
    const oldMarkers = scene.getObjectByName('markers');
    if (oldMarkers) {
      scene.remove(oldMarkers);
      oldMarkers.traverse((o) => {
        if (o instanceof THREE.Points || o instanceof THREE.LineSegments) {
          o.geometry.dispose();
          (o.material as THREE.Material).dispose();
        }
      });
    }

    const selF = new Set(selection.faces);
    const selV = new Set(selection.vertices);

    // 面（每个面一个 Mesh，userData.faceId 供拾取）
    for (const f of mesh.faces.values()) {
      const pts = f.loop.map((id) => {
        const v = mesh.vertices.get(id)!;
        return new THREE.Vector3(...v.p);
      });
      const tris = triangulate(pts);
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      geo.setIndex(tris);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: selF.has(f.id) ? COL_FACE_SEL : COL_FACE,
        flatShading: true,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const fm = new THREE.Mesh(geo, mat);
      fm.userData.faceId = f.id;
      faceGroup.add(fm);
    }

    // 边线：普通边深色，边界边青色；同一份几何也用于 edge 模式拾取
    const edgeMap = buildEdgeMap(mesh);
    const pos: number[] = [];
    const posB: number[] = [];
    const edgeList: [number, number][] = [];
    const pickPos: number[] = [];
    for (const e of edgeMap.values()) {
      const a = mesh.vertices.get(e.a)!.p;
      const b = mesh.vertices.get(e.b)!.p;
      (e.uses.length === 1 ? posB : pos).push(...a, ...b);
      edgeList.push([e.a, e.b]);
      pickPos.push(...a, ...b);
    }
    edgeListRef.current = edgeList;
    const edgesGroup = new THREE.Group();
    edgesGroup.name = 'edges';
    const mkLines = (arr: number[], color: THREE.Color) => {
      if (arr.length === 0) return;
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
      edgesGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color })));
    };
    mkLines(pos, COL_EDGE);
    mkLines(posB, COL_EDGE_BOUNDARY);
    const pickGeo = new THREE.BufferGeometry();
    pickGeo.setAttribute('position', new THREE.Float32BufferAttribute(pickPos, 3));
    const pickLines = new THREE.LineSegments(pickGeo, new THREE.LineBasicMaterial({ visible: false }));
    pickLines.frustumCulled = false;
    edgesGroup.add(pickLines);
    pickEdgesRef.current = pickLines;
    scene.add(edgesGroup);

    // 叠加层：锁边/候选/拒绝边 + 误差测点
    const markerGroup = new THREE.Group();
    markerGroup.name = 'markers';
    if (edgeMarkers && edgeMarkers.length > 0) {
      const byColor = new Map<string, number[]>();
      for (const mk of edgeMarkers) {
        const a = mesh.vertices.get(mk.a)?.p;
        const b = mesh.vertices.get(mk.b)?.p;
        if (!a || !b) continue;
        const arr = byColor.get(mk.color) ?? [];
        arr.push(...a, ...b);
        byColor.set(mk.color, arr);
      }
      for (const [color, arr] of byColor) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
        markerGroup.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: new THREE.Color(color) })));
      }
    }
    if (pointMarkers && pointMarkers.length > 0) {
      const byColor = new Map<string, Vec3[]>();
      for (const pm of pointMarkers) {
        const arr = byColor.get(pm.color) ?? [];
        arr.push(pm.p);
        byColor.set(pm.color, arr);
      }
      for (const [color, pts] of byColor) {
        const g = new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p)));
        markerGroup.add(new THREE.Points(g, new THREE.PointsMaterial({
          color: new THREE.Color(color), size: 10, sizeAttenuation: false,
        })));
      }
    }
    scene.add(markerGroup);

    // 顶点云
    const vids = [...mesh.vertices.keys()];
    vidListRef.current = vids;
    const vpos = new Float32Array(vids.length * 3);
    const vcol = new Float32Array(vids.length * 3);
    vids.forEach((vid, i) => {
      const v = mesh.vertices.get(vid)!;
      vpos.set(v.p, i * 3);
      const c = selV.has(vid) ? COL_VTX_SEL : COL_VTX;
      vcol.set([c.r, c.g, c.b], i * 3);
    });
    const vgeo = new THREE.BufferGeometry();
    vgeo.setAttribute('position', new THREE.BufferAttribute(vpos, 3));
    vgeo.setAttribute('color', new THREE.BufferAttribute(vcol, 3));
    const vmat = new THREE.PointsMaterial({ size: 7, sizeAttenuation: false, vertexColors: true });
    const points = new THREE.Points(vgeo, vmat);
    scene.add(points);
    pointsRef.current = points;
  }, [mesh, selection, edgeMarkers, pointMarkers]);

  return (
    <div className="viewport-wrap">
      {title && <div className="viewport-title">{title}</div>}
      <div ref={mountRef} className="viewport" data-mode={mode} />
    </div>
  );
}

/** 无向边 key 辅助（与 validate.edgeKey 同口径），供 App 去重。 */
export const pairKey = (a: number, b: number): string => edgeKey(a, b);
