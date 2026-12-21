export { openIndex, indexProject, syncIndex, executeTool, getStats, closeIndex, checkIndexHealth, type CodeGraphInstance, type IndexProjectOptions } from "./bridge.js";
export {
  inspectIndexHealth,
  expectedCodeGraphSchemaVersion,
  type IndexHealth,
} from "./index-state.js";
export { normalizeRepoUrl, sourceKey, parseSourceKey } from "./normalize.js";
