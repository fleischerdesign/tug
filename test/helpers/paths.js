import fs from 'node:fs';
import path from 'node:path';

/**
 * The host's canonical spelling of a local path: realpath of the nearest existing ancestor plus
 * the missing components. macOS reports /private/var for /var and /private/tmp for /tmp, while a
 * test's temporary directory is usually created through the alias; product code returns the real
 * path, so expected paths in tests should use this spelling too.
 */
export function canonicalPath(value) {
  let current = path.resolve(value);
  const missing = [];
  for (;;) {
    try {
      fs.lstatSync(current);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
  const real = fs.realpathSync(current);
  return missing.length === 0 ? real : path.join(real, ...missing);
}

/**
 * Whether a directory's filesystem keeps `A` and `a` distinct. Tests that force a synthetic
 * case-folding probe need a genuinely case-sensitive backing store; a folding volume cannot
 * represent the premise.
 */
export function caseSensitiveVolume(directory) {
  const upper = path.join(directory, '.tug-case-probe-A');
  const lower = path.join(directory, '.tug-case-probe-a');
  try {
    fs.writeFileSync(upper, 'upper');
    fs.writeFileSync(lower, 'lower');
    return fs.readFileSync(upper, 'utf8') === 'upper';
  } catch {
    return false;
  } finally {
    fs.rmSync(upper, { force: true });
    fs.rmSync(lower, { force: true });
  }
}
