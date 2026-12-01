import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Mesh, serializeMesh } from './mesh/types';
import { History, Selection, restoreSnapshot, snapshotOf } from './mesh/history';
import { OpResult, extrudeFaces, moveVertex } from './mesh/ops';
import { adjacencyStats, buildEdgeMap } from './mesh/validate';
import { exportOBJ, importOBJ } from './mesh/obj';
import { TEMPLATES, makeRidgeSheet } from './mesh/templates';
import { triangleCountOf } from './mesh/triangulate';
import {
  ERROR_DISCLAIMER,
  HausdorffResult,
  samplePoints,
} from './mesh/error';
import {
  EdgeAttempt,
  REJECT_TEXT,
  SimplifyResult,
  SimplifyStrategy,
  STOP_TEXT,
  initQuadrics,
  rankEdges,
  simplifyMesh,
} from './mesh/simplify';
import { CameraSync, EdgeMarker, PickMode, PointMarker, Viewport, pairKey } from './ui/Viewport';
import { ProjectRecord, deleteProject, listProjects, recordToMesh, saveProject } from './store/db';

interface LogEntry {
  id: number;
  kind: 'ok' | 'err' | 'info';
  text: string;
}

let logId = 1;

const COL_LOCK = '#ffd43b';
const COL_REJECT = '#ff6b6b';
const COL_SAMPLE = '#e599f7';
const COL_WORST = '#ff3860';

export default function App() {
  const [mesh, setMesh] = useState<Mesh>(() => TEMPLATES[2].make()); // 默认细分方盒 2×2
  const [selection, setSelection] = useState<Selection>({ vertices: [], faces: [] });
  const [mode, setMode] = useState<PickMode>('face');
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [distance, setDistance] = useState('0.3');
  const [moveXYZ, setMoveXYZ] = useState({ x: '', y: '', z: '' });
  const [projectName, setProjectName] = useState('未命名工程');
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [fitSignal, setFitSignal] = useState(0);
  const [histVer, setHistVer] = useState(0);

  // 简化相关状态
  const [lockedPairs, setLockedPairs] = useState<[number, number][]>([]);
  const [strategy, setStrategy] = useState<SimplifyStrategy>('length');
  const [targetInput, setTargetInput] = useState('24');
  const [thresholdInput, setThresholdInput] = useState('0.4');
  const [budgetInput, setBudgetInput] = useState('');
  const [session, setSession] = useState<SimplifyResult | null>(null);
  const [showSamples, setShowSamples] = useState(true);
  const cameraSyncRef = useRef(new CameraSync());

  const historyRef = useRef(new History());
  const fileRef = useRef<HTMLInputElement>(null);

  const log = useCallback((kind: LogEntry['kind'], text: string) => {
    setLogs((ls) => [...ls.slice(-199), { id: logId++, kind, text }]);
  }, []);

  // 初始校验日志（StrictMode 双挂载下只记一次）
  const initLogged = useRef(false);
  useEffect(() => {
    if (initLogged.current) return;
    initLogged.current = true;
    const stats = adjacencyStats(buildEdgeMap(mesh));
    log('info', `已载入「细分方盒 2×2」：邻接重建 ${stats.edgeCount} 条边（共享 ${stats.sharedEdgeCount}，边界 ${stats.boundaryEdgeCount}）`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const stats = useMemo(() => adjacencyStats(buildEdgeMap(mesh)), [mesh]);
  const triEquivalent = useMemo(() => triangleCountOf(mesh), [mesh]);

  /** 统一的操作提交入口：成功才替换模型并记录历史，失败保持旧模型并逐条报告。 */
  const commit = useCallback(
    (label: string, r: OpResult) => {
      if (r.ok) {
        historyRef.current.push(mesh, selection, label);
        setMesh(r.mesh);
        setSelection(r.newSelection);
        setHistVer((v) => v + 1);
        log('ok', `${label} ✓ ${r.log.detail}｜邻接重建：${r.log.edgesRebuilt} 边（共享 ${r.log.sharedEdges}，边界 ${r.log.boundaryEdges}）`);
      } else {
        if (r.log) log('info', `${label} 前置工作量：邻接重建 ${r.log.edgesRebuilt} 边`);
        for (const is of r.issues) log('err', `${label} 失败，保持旧模型：${is.message}`);
      }
    },
    [mesh, selection, log],
  );

  const loadTemplate = useCallback(
    (key: string) => {
      const t = TEMPLATES.find((t) => t.key === key)!;
      const m = t.make();
      historyRef.current.clear();
      setMesh(m);
      setSelection({ vertices: [], faces: [] });
      setSession(null);
      setFitSignal((v) => v + 1);
      setHistVer((v) => v + 1);
      // 尖脊开口板：自动预填脊线锁边（开口边界由视口青色高亮）
      if (key === 'ridge') {
        const ridge = makeRidgeSheet();
        const pairs = ridge.ridgeEdges.map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as [number, number]);
        setLockedPairs(pairs);
        setTargetInput('100');
        setThresholdInput('0.05');
        log('info', `尖脊开口板：已锁定 ${pairs.length} 条尖脊折痕边；孔洞与外轮廓为边界边（青），边界顶点不可移动`);
      } else {
        setLockedPairs([]);
      }
      const s = adjacencyStats(buildEdgeMap(m));
      log('info', `载入模板「${t.name}」：${m.vertices.size} 顶点 / ${m.faces.size} 面（折合 ${triangleCountOf(m)} 三角）；邻接重建 ${s.edgeCount} 边`);
    },
    [log],
  );

  // ---------- 选择 / 锁边 ----------
  const onPick = useCallback(
    (kind: PickMode, id: number | [number, number], additive: boolean) => {
      if (kind === 'edge') {
        const [ea, eb] = id as [number, number];
        const key = pairKey(ea, eb);
        setLockedPairs((prev) => {
          if (prev.some((p) => pairKey(p[0], p[1]) === key)) {
            log('info', `解锁边 (${Math.min(ea, eb)}, ${Math.max(ea, eb)})`);
            return prev.filter((p) => pairKey(p[0], p[1]) !== key);
          }
          log('info', `锁定边 (${Math.min(ea, eb)}, ${Math.max(ea, eb)})：锁边本身与其端点在简化时都不许移动`);
          return [...prev, [Math.min(ea, eb), Math.max(ea, eb)]];
        });
        return;
      }
      setSelection((sel) => {
        if (kind === 'vertex') {
          const vid = id as number;
          const has = sel.vertices.includes(vid);
          const vertices = additive ? (has ? sel.vertices.filter((v) => v !== vid) : [...sel.vertices, vid]) : [vid];
          return { vertices, faces: [] };
        }
        const fid = id as number;
        const has = sel.faces.includes(fid);
        const faces = additive ? (has ? sel.faces.filter((f) => f !== fid) : [...sel.faces, fid]) : [fid];
        return { vertices: [], faces };
      });
    },
    [log],
  );
  const clearSelection = useCallback(() => setSelection({ vertices: [], faces: [] }), []);
  /** 并排比较阶段两个视口只读：拾取不产生任何修改。 */
  const noopPick = useCallback(() => {}, []);
  const clearLocks = useCallback(() => {
    setLockedPairs([]);
    log('info', '已清空全部锁边');
  }, [log]);

  // ---------- 移动顶点 ----------
  const singleVertex = selection.vertices.length === 1 ? selection.vertices[0] : null;
  useEffect(() => {
    if (singleVertex !== null) {
      const v = mesh.vertices.get(singleVertex);
      if (v) setMoveXYZ({ x: String(v.p[0]), y: String(v.p[1]), z: String(v.p[2]) });
    }
  }, [singleVertex, mesh]);

  const applyMove = () => {
    if (singleVertex === null) return;
    const x = Number(moveXYZ.x), y = Number(moveXYZ.y), z = Number(moveXYZ.z);
    commit(`移动顶点 ${singleVertex}`, moveVertex(mesh, singleVertex, [x, y, z]));
  };

  // ---------- 挤出 ----------
  const applyExtrude = () => {
    const d = Number(distance);
    commit(`挤出 ${selection.faces.length} 面`, extrudeFaces(mesh, { faceIds: selection.faces, distance: d }));
  };

  // ---------- 边坍缩简化 ----------
  const runSimplify = () => {
    const target = Math.floor(Number(targetInput));
    const threshold = Number(thresholdInput);
    const budget = budgetInput.trim() === '' ? undefined : Math.max(1, Math.floor(Number(budgetInput)));
    if (!Number.isFinite(target) || target < 1) {
      log('err', '生成候选失败：目标三角数必须是 >= 1 的整数');
      return;
    }
    if (!Number.isFinite(threshold) || threshold < 0) {
      log('err', '生成候选失败：测点距离阈值必须是 >= 0 的有限数');
      return;
    }
    if (target >= triEquivalent) {
      log('err', `生成候选失败：目标三角数 ${target} 不小于当前折合三角数 ${triEquivalent}，无可简化空间`);
      return;
    }
    // 锁边合法性：端点必须存在
    const bad = lockedPairs.filter(([a, b]) => !mesh.vertices.has(a) || !mesh.vertices.has(b));
    if (bad.length > 0) {
      log('err', `生成候选失败：锁边引用了当前模型不存在的顶点 ${JSON.stringify(bad)}（模型更换后请重选锁边）`);
      return;
    }
    try {
      const r = simplifyMesh(mesh, {
        lockedEdges: lockedPairs,
        targetTriangles: target,
        errorThreshold: threshold,
        strategy,
        budget,
      });
      setSession(r);
      setFitSignal((v) => v + 1);
      const rep = r.report;
      log(
        rep.stopReason === 'target-reached' ? 'ok' : 'info',
        `[${strategy === 'length' ? '边长度优先' : '平面误差优先'}] 候选生成：${rep.initialTriangles}→${rep.finalTriangles} 三角，` +
          `接受坍缩 ${rep.acceptedCollapses} 次（移除坍线三角 ${rep.removedTriangles} 个），拒绝 ${rep.rejectedAttempts} 次；` +
          `停止原因：${STOP_TEXT[rep.stopReason]}；双向测点误差最大值 ${rep.finalError.max.toExponential(4)}（阈值 ${threshold}）`,
      );
      if (rep.stopReason !== 'target-reached') {
        log('info', `实际面数 ${rep.finalTriangles}（目标 ${target}）。${STOP_TEXT[rep.stopReason]}`);
      }
    } catch (e) {
      log('err', `生成候选异常：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const confirmCandidate = () => {
    if (!session) return;
    historyRef.current.push(mesh, selection, '确认低模候选替换');
    setMesh(session.candidate);
    // 锁边端点在候选中仍然存在且未移动，锁边集合继续有效
    setSelection({ vertices: [], faces: [] });
    setSession(null);
    setHistVer((v) => v + 1);
    setFitSignal((v) => v + 1);
    log('ok', '已确认替换当前模型为低模候选；原参照保留在撤销历史中，撤销可回到原网格');
  };

  const cancelCandidate = () => {
    if (!session) return;
    log('info', '已取消替换：当前模型保持原网格不变，候选已丢弃');
    setSession(null);
  };

  // 并排视口叠加层
  const overlays = useMemo(() => {
    if (!session) return { refEdges: [], refPoints: [], candEdges: [], candPoints: [] };
    const lockMarkers = (m: Mesh): EdgeMarker[] =>
      lockedPairs
        .filter(([a, b]) => m.vertices.has(a) && m.vertices.has(b))
        .map(([a, b]) => ({ a, b, color: COL_LOCK }));
    const candEdgeKeys = new Set([...buildEdgeMap(session.candidate).keys()]);
    const rejectedMarkers: EdgeMarker[] = session.report.attempts
      .filter((a2) => a2.status === 'rejected')
      .filter((a2) => candEdgeKeys.has(pairKey(a2.edge[0], a2.edge[1])))
      .map((a2) => ({ a: a2.edge[0], b: a2.edge[1], color: COL_REJECT }));
    const pointOf = (h: HausdorffResult, which: 'refToCandidate' | 'candidateToRef'): PointMarker[] => {
      if (!showSamples) return [];
      const dir = h[which];
      return [{ p: dir.worst.sample.p, color: COL_WORST }];
    };
    const allSamples = (m: Mesh): PointMarker[] =>
      showSamples ? samplePoints(m).map((s) => ({ p: s.p, color: COL_SAMPLE })) : [];
    return {
      refEdges: lockMarkers(session.reference.mesh),
      refPoints: [...allSamples(session.reference.mesh), ...pointOf(session.report.finalError, 'refToCandidate')],
      candEdges: [...lockMarkers(session.candidate), ...rejectedMarkers],
      candPoints: [...allSamples(session.candidate), ...pointOf(session.report.finalError, 'candidateToRef')],
    };
  }, [session, lockedPairs, showSamples]);

  // ---------- 撤销/重做 ----------
  const undo = () => {
    const s = historyRef.current.undo(snapshotOf(mesh, selection, ''));
    if (!s) return;
    const r = restoreSnapshot(s);
    setMesh(r.mesh);
    setSelection(r.selection);
    setSession(null);
    setHistVer((v) => v + 1);
    log('info', `撤销 →「${s.label}」之前的状态（拓扑与选择已恢复）`);
  };
  const redo = () => {
    const s = historyRef.current.redo(snapshotOf(mesh, selection, ''));
    if (!s) return;
    const r = restoreSnapshot(s);
    setMesh(r.mesh);
    setSelection(r.selection);
    setSession(null);
    setHistVer((v) => v + 1);
    log('info', `重做 →「${s.label}」`);
  };

  // ---------- OBJ ----------
  const doExport = () => {
    const text = exportOBJ(mesh, projectName || 'model');
    const blob = new Blob([text], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${projectName || 'model'}.obj`;
    a.click();
    URL.revokeObjectURL(a.href);
    log('ok', `已导出 OBJ：${mesh.vertices.size} 顶点 / ${mesh.faces.size} 面（不含应用身份，重读后重新分配）`);
  };

  const doImport = async (file: File) => {
    const text = await file.text();
    const r = importOBJ(text);
    if (!r.ok) {
      for (const is of r.issues) log('err', `导入 ${file.name} 失败，保持旧模型：${is.message}`);
      return;
    }
    historyRef.current.push(mesh, selection, `导入 ${file.name}`);
    setMesh(r.mesh);
    setSelection({ vertices: [], faces: [] });
    setLockedPairs([]);
    setSession(null);
    setFitSignal((v) => v + 1);
    setHistVer((v) => v + 1);
    for (const w of r.warnings) log('info', `导入提示：${w}`);
    const s = adjacencyStats(buildEdgeMap(r.mesh));
    log('ok', `导入 ${file.name} ✓ 重新分配身份：${r.mesh.vertices.size} 顶点 / ${r.mesh.faces.size} 面；坐标与面邻接核对通过（${s.edgeCount} 边，边界 ${s.boundaryEdgeCount}）`);
  };

  // ---------- IndexedDB 工程 ----------
  const refreshProjects = useCallback(async () => {
    try {
      setProjects(await listProjects());
    } catch (e) {
      log('err', `读取工程列表失败：${e}`);
    }
  }, [log]);
  useEffect(() => { refreshProjects(); }, [refreshProjects]);

  const doSave = async () => {
    try {
      const existing = projects.find((p) => p.name === projectName);
      const rec: ProjectRecord = {
        id: existing?.id,
        name: projectName || '未命名工程',
        updatedAt: Date.now(),
        mesh: serializeMesh(mesh),
        selection,
      };
      await saveProject(rec);
      await refreshProjects();
      log('ok', `工程「${rec.name}」已保存到 IndexedDB`);
    } catch (e) {
      log('err', `保存失败：${e}`);
    }
  };

  const doLoad = async (rec: ProjectRecord) => {
    const r = recordToMesh(rec);
    historyRef.current.push(mesh, selection, `加载工程 ${rec.name}`);
    setMesh(r.mesh);
    setSelection(r.selection);
    setLockedPairs([]);
    setSession(null);
    setProjectName(rec.name);
    setFitSignal((v) => v + 1);
    setHistVer((v) => v + 1);
    log('ok', `已加载工程「${rec.name}」：${r.mesh.vertices.size} 顶点 / ${r.mesh.faces.size} 面`);
  };

  const doDelete = async (id: number) => {
    await deleteProject(id);
    await refreshProjects();
    log('info', '已删除工程记录');
  };

  const selFaceIds = selection.faces.join(', ');
  const hist = historyRef.current;
  void histVer;

  // 候选会话的试边明细表
  const attempts: EdgeAttempt[] = session?.report.attempts ?? [];
  const queuePreview = useMemo(() => {
    if (!session) return [];
    // 候选队列：在最终候选上按当前策略成本重新评分排序（前 12 条）
    const quadrics = strategy === 'quadric' ? initQuadrics(session.candidate) : undefined;
    return rankEdges(session.candidate, lockedPairs, strategy, quadrics).slice(0, 12);
  }, [session, lockedPairs, strategy]);

  return (
    <div className="app">
      <header>
        <h1>低面数建模工作台</h1>
        <div className="templates">
          {TEMPLATES.map((t) => (
            <button key={t.key} onClick={() => loadTemplate(t.key)}>{t.name}</button>
          ))}
        </div>
        <div className="spacer" />
        <button disabled={!hist.canUndo()} onClick={undo}>⟲ 撤销</button>
        <button disabled={!hist.canRedo()} onClick={redo}>⟳ 重做</button>
      </header>

      <main>
        {session ? (
          <div className="split">
            <Viewport
              mesh={session.reference.mesh}
              selection={{ vertices: [], faces: [] }}
              mode={mode}
              fitSignal={fitSignal}
              onPick={noopPick}
              onClearSelection={clearSelection}
              edgeMarkers={overlays.refEdges}
              pointMarkers={overlays.refPoints}
              cameraSync={cameraSyncRef.current}
              title="原始参照（三角化后的原模型，只读）"
            />
            <Viewport
              mesh={session.candidate}
              selection={{ vertices: [], faces: [] }}
              mode={mode}
              fitSignal={fitSignal}
              onPick={noopPick}
              onClearSelection={clearSelection}
              edgeMarkers={overlays.candEdges}
              pointMarkers={overlays.candPoints}
              cameraSync={cameraSyncRef.current}
              title={`低模候选 ${session.report.finalTriangles} 三角（红=被拒边，金=锁边，紫=测点，红点=最差测点）`}
            />
          </div>
        ) : (
          <Viewport
            mesh={mesh}
            selection={selection}
            mode={mode}
            fitSignal={fitSignal}
            onPick={onPick}
            onClearSelection={clearSelection}
            edgeMarkers={lockedPairs
              .filter(([a, b]) => mesh.vertices.has(a) && mesh.vertices.has(b))
              .map(([a, b]) => ({ a, b, color: COL_LOCK }))}
          />
        )}

        <aside>
          <section>
            <h2>选择 / 锁边</h2>
            <div className="row">
              <button className={mode === 'face' ? 'active' : ''} onClick={() => setMode('face')}>面模式</button>
              <button className={mode === 'vertex' ? 'active' : ''} onClick={() => setMode('vertex')}>顶点模式</button>
              <button className={mode === 'edge' ? 'active' : ''} onClick={() => setMode('edge')}>边模式（锁边）</button>
              <button onClick={clearSelection}>清空选择</button>
            </div>
            <p className="hint">点击选择，Shift/Ctrl+点击加选；边模式下点击边即锁定/解锁。拖拽旋转，滚轮缩放，右键平移。</p>
            <p className="stat">
              网格：{mesh.vertices.size} 顶点 / {mesh.faces.size} 面 / {stats.edgeCount} 边
              （折合 {triEquivalent} 三角；共享 {stats.sharedEdgeCount}，边界 {stats.boundaryEdgeCount}）
            </p>
            {selection.faces.length > 0 && <p className="stat">已选面：[{selFaceIds}]</p>}
            {selection.vertices.length > 0 && <p className="stat">已选顶点：[{selection.vertices.join(', ')}]</p>}
            <div className="row" style={{ marginTop: 6 }}>
              <span className="badge lock">锁边 {lockedPairs.length}</span>
              <button onClick={clearLocks} disabled={lockedPairs.length === 0}>清空锁边</button>
            </div>
            {lockedPairs.length > 0 && (
              <ul className="locklist">
                {lockedPairs.map(([a, b]) => (
                  <li key={pairKey(a, b)}>
                    <span>({a}, {b})</span>
                    <button
                      className="link danger"
                      onClick={() => setLockedPairs((p) => p.filter((x) => pairKey(x[0], x[1]) !== pairKey(a, b)))}
                    >
                      解锁
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h2>边坍缩简化（生成独立候选，原模型不动）</h2>
            <div className="row">
              <label>
                <input
                  type="radio"
                  name="strategy"
                  checked={strategy === 'length'}
                  onChange={() => setStrategy('length')}
                />
                边长度优先
              </label>
              <label>
                <input
                  type="radio"
                  name="strategy"
                  checked={strategy === 'quadric'}
                  onChange={() => setStrategy('quadric')}
                />
                原始邻面平面误差优先
              </label>
            </div>
            <div className="row xyz">
              <label>
                目标三角数
                <input value={targetInput} onChange={(e) => setTargetInput(e.target.value)} style={{ width: 90 }} />
              </label>
              <label>
                测点阈值
                <input value={thresholdInput} onChange={(e) => setThresholdInput(e.target.value)} style={{ width: 90 }} />
              </label>
              <label>
                尝试预算（空=边数）
                <input value={budgetInput} onChange={(e) => setBudgetInput(e.target.value)} style={{ width: 90 }} />
              </label>
            </div>
            <div className="row" style={{ marginTop: 6 }}>
              <button onClick={runSimplify} disabled={session !== null}>生成低模候选</button>
              <button
                onClick={() => { setTargetInput('100'); setThresholdInput('0.05'); }}
                disabled={session !== null}
              >
                尖脊演示参数
              </button>
            </div>
            <p className="hint disclaimer">
              唯一操作：把非锁定边两端点合并到中点；边界顶点、锁边端点不许移动；坍成线的关联三角形移除，
              其余面不得翻向/退化/自交，整网须保持流形，否则该边被拒绝并记录原因。
            </p>
            <p className="hint disclaimer">⚠ {ERROR_DISCLAIMER}</p>
          </section>

          {session && (
            <section>
              <h2>候选比较与确认</h2>
              <p className="stat">
                三角 {session.report.initialTriangles} → {session.report.finalTriangles}（目标 {session.report.targetTriangles}）；
                顶点 {session.report.initialVertices} → {session.report.finalVertices}
              </p>
              <p className="stat">
                接受坍缩 {session.report.acceptedCollapses} 次，拒绝 {session.report.rejectedAttempts} 次，
                移除坍线三角 {session.report.removedTriangles} 个
              </p>
              <p className={`stat ${session.report.stopReason === 'target-reached' ? 'ok-text' : 'warn-text'}`}>
                停止原因：{STOP_TEXT[session.report.stopReason]}
              </p>
              <p className="stat">
                双向测点误差最大值：<b>{session.report.finalError.max.toExponential(4)}</b>
                （阈值 {session.report.errorThreshold}）
              </p>
              <p className="hint">
                原→候 {session.report.finalError.refToCandidate.max.toExponential(4)}
                （最差测点 {session.report.finalError.refToCandidate.worst.sample.kind} {session.report.finalError.refToCandidate.worst.sample.ref}）；
                候→原 {session.report.finalError.candidateToRef.max.toExponential(4)}
                （最差测点 {session.report.finalError.candidateToRef.worst.sample.kind} {session.report.finalError.candidateToRef.worst.sample.ref}）；
                测点数 原 {session.report.finalError.sampleCounts.ref} / 候 {session.report.finalError.sampleCounts.candidate}
              </p>
              <p className="hint disclaimer">⚠ {session.report.disclaimer}</p>
              <div className="row" style={{ marginTop: 6 }}>
                <button className="active" onClick={confirmCandidate}>确认替换当前模型</button>
                <button onClick={cancelCandidate}>取消（保持原网格）</button>
                <label>
                  <input type="checkbox" checked={showSamples} onChange={(e) => setShowSamples(e.target.checked)} />
                  显示测点
                </label>
              </div>

              <h3 className="subhead">试边记录（候选队列实际消费顺序）</h3>
              <div className="tablewrap">
                <table>
                  <thead>
                    <tr><th>#</th><th>边</th><th>成本</th><th>结果</th><th>拒绝原因 / 误差</th></tr>
                  </thead>
                  <tbody>
                    {attempts.map((a2) => (
                      <tr key={a2.iteration} className={a2.status}>
                        <td>{a2.iteration}</td>
                        <td>({a2.edge[0]},{a2.edge[1]})</td>
                        <td>{a2.cost.toExponential(3)}</td>
                        <td>{a2.status === 'accepted' ? '接受' : '拒绝'}</td>
                        <td>
                          {a2.status === 'accepted'
                            ? `移除 ${a2.removedFaces?.length ?? 0} 三角，误差 ${(a2.errorAfter ?? 0).toExponential(3)}`
                            : `${a2.reason ? REJECT_TEXT[a2.reason] : ''}${a2.errorAfter !== undefined ? `（${a2.errorAfter.toExponential(3)}）` : ''}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <h3 className="subhead">最终候选上的边排序预览（前 {queuePreview.length} 条，{strategy === 'length' ? '长度' : '平面误差'} 成本）</h3>
              <div className="tablewrap">
                <table>
                  <thead>
                    <tr><th>边</th><th>成本</th><th>长度</th><th>可试</th><th>排除原因</th></tr>
                  </thead>
                  <tbody>
                    {queuePreview.map((r) => (
                      <tr key={r.key} className={r.eligible ? '' : 'dim'}>
                        <td>({r.a},{r.b})</td>
                        <td>{r.cost.toExponential(3)}</td>
                        <td>{r.length.toExponential(3)}</td>
                        <td>{r.eligible ? '是' : '否'}</td>
                        <td>{r.reason ? REJECT_TEXT[r.reason] : (r.boundary ? '边界边' : '—')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          <section>
            <h2>移动顶点</h2>
            {singleVertex === null ? (
              <p className="hint">顶点模式下选择恰好 1 个顶点后可编辑坐标。</p>
            ) : (
              <>
                <div className="row xyz">
                  {(['x', 'y', 'z'] as const).map((k) => (
                    <label key={k}>
                      {k.toUpperCase()}
                      <input
                        value={moveXYZ[k]}
                        onChange={(e) => setMoveXYZ({ ...moveXYZ, [k]: e.target.value })}
                      />
                    </label>
                  ))}
                </div>
                <button onClick={applyMove}>应用新坐标（顶点 {singleVertex}）</button>
              </>
            )}
          </section>

          <section>
            <h2>挤出选区</h2>
            <div className="row">
              <label>
                法向距离
                <input value={distance} onChange={(e) => setDistance(e.target.value)} style={{ width: 90 }} />
              </label>
              <button disabled={selection.faces.length === 0} onClick={applyExtrude}>
                挤出 {selection.faces.length > 0 ? `${selection.faces.length} 面` : ''}
              </button>
            </div>
            <p className="hint">选区须连通、共面、朝向一致；只在选区外轮廓与孔洞边界补侧壁，内部共享边不生隔墙。负值向反方向挤出。</p>
          </section>

          <section>
            <h2>工程（IndexedDB）</h2>
            <div className="row">
              <input value={projectName} onChange={(e) => setProjectName(e.target.value)} style={{ flex: 1 }} />
              <button onClick={doSave}>保存</button>
            </div>
            <ul className="projects">
              {projects.map((p) => (
                <li key={p.id}>
                  <button className="link" onClick={() => doLoad(p)}>{p.name}</button>
                  <span className="hint">{new Date(p.updatedAt).toLocaleString()}</span>
                  <button className="link danger" onClick={() => doDelete(p.id!)}>删</button>
                </li>
              ))}
              {projects.length === 0 && <li className="hint">暂无已保存工程</li>}
            </ul>
          </section>

          <section>
            <h2>OBJ 导入 / 导出</h2>
            <div className="row">
              <button onClick={doExport}>导出 OBJ</button>
              <button onClick={() => fileRef.current?.click()}>导入 OBJ…</button>
              <input
                ref={fileRef}
                type="file"
                accept=".obj,text/plain"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) doImport(f);
                  e.target.value = '';
                }}
              />
            </div>
            <p className="hint">OBJ 不含应用身份：重读后重新分配 id，并核对坐标与面邻接；确认替换后的面数与 OBJ 重读面数一致。</p>
          </section>

          <section className="logsec">
            <h2>日志（邻接重建与校验）</h2>
            <div className="log">
              {logs.map((l) => (
                <div key={l.id} className={`logline ${l.kind}`}>{l.text}</div>
              ))}
            </div>
          </section>
        </aside>
      </main>
    </div>
  );
}
