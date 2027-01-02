// 模块一：游戏内部控制 bridge（统一出口）。
export { BridgeClient, defaultBridgeDirCandidates } from './client.mjs';
export { BridgeError, OP_SPECS, ACTIONS, validateOps, preflightOps, eventsAfter } from './protocol.mjs';
export { createBridgeTools, STATUS_SCHEMA } from './tools.mjs';
export { BUILTIN_TREES, DEFAULT_TREE_FILE, listActionTrees, loadCustomTrees, expandActionTree } from './actiontree.mjs';
