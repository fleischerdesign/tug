/** Public API: configuration plus the tug.agent.v1 controller. */
export { compileExcludes, configDirOf, configPaths, createProjectFromRegistry, defaultRemoteRoot, defaultWorkspaceName, initProjectConfig, loadConfig, loadConfigDocuments, loadHostRegistry, loadProjectConfig, saveConfigDocuments, } from './config.js';
export { TugError, friendlyErrorMessage } from './errors.js';
export { EDIT_PREVIEW_CHARS, EDIT_SNIPPET_MAX_CHARS, MODEL_TEXT_MAX_CHARS, PERMISSION_PREVIEW_CHARS, REMOTE_READ_DEFAULT_LINES, REMOTE_TEXT_MAX_FILE_BYTES, applyEdit, assertEditableText, countTextLines, decodeText, editSnippet, encodeText, findOccurrences, lineNumberAt, lineWindow, } from './remote-text.js';
export { HostUnreachableError, candidateHosts, hostViews, probeHost, resolveHost, selectHost, withProbes } from './hosts.js';
export { backgroundPinTtlMs, prepareBackgroundRun, runWorkspace, syncForRun } from './run.js';
export { PhaseTimings, RUN_PHASES, emitTimings, formatScanStats, formatTimings } from './timing.js';
export { PROCESS_SCAN_SCRIPT, inspectProcesses, joinProcessScan, parseProcessScan, processScanArgv, replicaIdForPath, unavailableProcessReport, } from './processes.js';
export { emptyScanStats, mergeScanStats } from './protocol/workspace.js';
export { replicaState } from './status.js';
export { AgentClient } from './protocol/client.js';
export { acquireClaim, processOwner } from './protocol/claim.js';
export { AgentError, exitCodeFor } from './protocol/errors.js';
export { artifactTarget, canonicalArtifactTarget, connectHost, connectProcess, connectSsh, execCommand, fetchArtifact, ensureReplica, getRemoteBytes, inspectRecovery, listWorkspaces, localDigest, openWorkspace, openWorkspaceUnmanaged, openRemoteFile, ownershipDigest, pinManifest, poolStatus, putRemoteBytes, putStream, recoverWorkspace, removeWorkspace, resolveReadReplica, startExecCommand, status, storeGc, syncWorkspace, unpinManifest, } from './protocol/operations.js';
export { CONTROL, DATA, DATA_HEADER_BYTES, MAX_CONTROL, MAX_DATA, MAX_DATA_BYTES, FrameDecoder, decodeData, encodeControl, encodeData, encodeFrame, } from './protocol/frame.js';
export { IROH_CONNECT_TIMEOUT_MS, IROH_DEFAULT_RELAY, connectionOptionsFor, endpointFields, endpointIdentity, irohArgs, irohHelperPath, irohKeyPath, irohTransport, irohTransportPaths, openTransport, sshArgs, spawnTransport, sshTransport, } from './protocol/transport.js';
export { manifestDigest, scanWorkspace, sha256File } from './protocol/workspace.js';
export { createFileScanCacheStore, decodeScanCache, encodeScanCache, identityOf, RACY_MARGIN_MS, sameIdentity, scanCacheFileName, storable, } from './protocol/scan-cache.js';
//# sourceMappingURL=index.js.map