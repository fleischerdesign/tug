/** The plugin's attached-routing status, shared with the extension status section. */
import fs from 'node:fs';
import path from 'node:path';
import { resolveStateRoot } from '../jobs/paths.js';
/** The file both the OpenCode plugin and the extension service resolve through the state root. */
export function routingStatusPath(env = process.env) {
    return path.join(resolveStateRoot(env), 'routing.json');
}
/**
 * Record the current routing status. Best effort: a status notice must never break plugin setup
 * or attached routing itself.
 */
export function writeRoutingStatus(status, env = process.env) {
    try {
        const file = routingStatusPath(env);
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, `${JSON.stringify({
            version: 1,
            state: status.state,
            missing: [...status.missing],
            updatedAt: Date.now(),
        })}\n`, { mode: 0o600 });
        fs.renameSync(temporary, file);
    }
    catch {
        // The tool output still carries the status; the sidebar note is optional.
    }
}
/** Read the last status the plugin wrote; `null` when none exists or the file is unreadable. */
export function readRoutingStatus(env = process.env) {
    try {
        const value = JSON.parse(fs.readFileSync(routingStatusPath(env), 'utf8'));
        if (value.state !== 'ok' && value.state !== 'degraded')
            return null;
        return {
            state: value.state,
            missing: Array.isArray(value.missing)
                ? value.missing.filter((entry) => typeof entry === 'string')
                : [],
        };
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=routing-status.js.map