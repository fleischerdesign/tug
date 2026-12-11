/** Environment overrides for controller paths and executables.
 *
 * Fleet-era names and `TUG_CONFIG` were removed in 0.19. They fail loudly rather than silently
 * falling back, so a stale environment cannot point Tug at a different directory.
 */
import os from 'node:os';
import path from 'node:path';
import { TugError } from './errors.js';
const CONFIG_DIR = 'tug';
const STATE_DIR = 'tug';
function homeOf(env) {
    const home = env.HOME ?? env.USERPROFILE;
    if (home && path.isAbsolute(home))
        return home;
    return os.homedir();
}
function configBase(env) {
    const xdg = env.XDG_CONFIG_HOME;
    return xdg ? path.resolve(xdg) : path.join(homeOf(env), '.config');
}
function stateBase(env) {
    return path.join(homeOf(env), '.local', 'state');
}
/** The default config directory for the current environment, before overrides. */
export function defaultConfigDir(env = process.env) {
    return path.join(configBase(env), CONFIG_DIR);
}
/** The default state directory for the current environment, before overrides. */
export function defaultStateDir(env = process.env) {
    return path.join(stateBase(env), STATE_DIR);
}
export function configDirOverride(env = process.env) {
    return env.TUG_CONFIG_DIR;
}
export function stateDirOverride(env = process.env) {
    return env.TUG_STATE_DIR;
}
export function agentPathOverride(env = process.env) {
    return env.TUG_AGENT_PATH;
}
export function sshPathOverride(env = process.env) {
    return env.TUG_SSH_PATH;
}
export function irohBinOverride(env = process.env) {
    return env.TUG_IROH_BIN;
}
/** Refuse removed environment names at startup instead of silently falling back. */
export function assertNoRemovedEnvironment(env = process.env) {
    const removed = Object.keys(env)
        .filter((name) => name === 'TUG_CONFIG' || name.startsWith('FLEET_'))
        .sort();
    if (removed.length === 0)
        return;
    throw new TugError('config-legacy', `${removed.join(', ')} ${removed.length === 1 ? 'was' : 'were'} removed in 0.19; unset ${removed.length === 1 ? 'it' : 'them'}`, {
        hint: removed.includes('TUG_CONFIG')
            ? 'TUG_CONFIG_DIR with the split hosts/project files replaces TUG_CONFIG'
            : 'use the TUG_* spelling of the same setting',
    });
}
//# sourceMappingURL=env.js.map