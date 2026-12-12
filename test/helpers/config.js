/** Split configuration fixtures for unit tests. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configPaths } from '../../dist/config.js';

export function tempDir(prefix = 'tug-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

export function writeHosts(configDir, hosts = { node: { ssh: 'test@127.0.0.1', port: 1 } }) {
  writeJson(path.join(configDir, 'hosts.json'), { version: 1, hosts });
  return path.join(configDir, 'hosts.json');
}

/**
 * Write the project file for a checkout. `name`/`scope` control the workspace identity; the
 * default is a name-scoped project so tests can assert an exact workspace id.
 */
export function writeProject(directory, configDir, overrides = {}) {
  const paths = configPaths(directory, { configDir });
  const project = {
    version: 1,
    name: overrides.name ?? 'test-project',
    scope: overrides.scope ?? 'name',
    ...(overrides.hosts === undefined ? {} : { hosts: overrides.hosts }),
    ...(overrides.requires === undefined ? {} : { requires: overrides.requires }),
    roots: overrides.roots ?? {},
    ...(overrides.rootBase === undefined ? {} : { rootBase: overrides.rootBase }),
    excludes: overrides.excludes ?? [],
    ...(overrides.only === undefined ? {} : { only: overrides.only }),
    env: overrides.env ?? {},
    ...(overrides.shellArgv === undefined
      ? { shell: overrides.shell ?? 'bash' }
      : { shellArgv: overrides.shellArgv }),
    ...(overrides.source === undefined ? {} : { source: overrides.source }),
    ...(overrides.search === undefined ? {} : { search: overrides.search }),
  };
  writeJson(paths.projectFile, project);
  return { paths, project };
}

/** A project plus host registry rooted in fresh temp directories. */
export function makeProject(prefix = 'tug-project-', overrides = {}) {
  const directory = tempDir(`${prefix}dir-`);
  const configDir = tempDir(`${prefix}config-`);
  const hosts = overrides.hostEntries ?? { node: { ssh: 'test@127.0.0.1', port: 1 } };
  writeHosts(configDir, hosts);
  const { paths, project } = writeProject(directory, configDir, overrides);
  return { directory, configDir, paths, project };
}
