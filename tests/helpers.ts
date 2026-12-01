// 测试辅助：从 validate/templates 重新导出常用函数
export { addFace, addVertex, createMesh } from '../src/mesh/types';
export { validateMesh } from '../src/mesh/validate';
import { Mesh } from '../src/mesh/types';
import { validateMesh } from '../src/mesh/validate';

export function validateMeshOk(m: Mesh): boolean {
  return validateMesh(m).length === 0;
}
