/**
 * The live OpenCode contract Tug's attached routing depends on.
 *
 * `scripts/check-contract.mjs` loads the built plugin into the latest OpenChamber's bundled
 * OpenCode server and checks every entry here. The plugin records the same entries at setup so a
 * missing native tool or field is visible as `routing: degraded` instead of silently staying local.
 */

export interface NativeToolContract {
  /** Input keys the attached override reads. */
  readonly fields: readonly string[];
  /**
   * A value the attached override returns as `output`; the native output schema must accept it.
   * Tools without an entry never set `output`.
   */
  readonly output?: unknown;
}

export const NATIVE_TOOL_CONTRACT: Readonly<Record<string, NativeToolContract>> = {
  read: {
    fields: ['path', 'offset', 'limit'],
    output: { type: 'directory', entries: ['src/app.ts'], next: 2 },
  },
  write: {
    fields: ['path', 'content'],
    output: 'Wrote file successfully: src/app.ts',
  },
  edit: {
    fields: ['path', 'oldString', 'newString', 'replaceAll'],
    output: 'Edited src/app.ts (1 replacement)',
  },
  glob: {
    fields: ['pattern', 'path', 'hidden', 'limit'],
    output: [{ path: 'src/app.ts', type: 'file' }],
  },
  grep: {
    fields: ['pattern', 'path', 'include', 'literal', 'caseSensitive', 'limit'],
    output: [{
      entry: { path: 'src/app.ts', type: 'file' },
      line: 1,
      offset: 0,
      text: 'const answer = 42',
      submatches: [],
    }],
  },
  shell: {
    fields: ['command', 'workdir', 'background', 'timeout'],
    output: { output: 'build finished', exitCode: 0, wallTimeSeconds: 1 },
  },
  patch: {
    fields: ['patchText'],
  },
};

export const NATIVE_TOOL_NAMES: readonly string[] = Object.keys(NATIVE_TOOL_CONTRACT);

/** Plugin context APIs the attached routing calls; a missing one is a broken OpenCode contract. */
export const PLUGIN_API_PATHS = [
  'session.instructions.entry.put',
  'permission.assert',
  'session.synthetic',
  'storage.get',
  'event.subscribe',
] as const;

export interface RoutingStatus {
  readonly state: 'ok' | 'degraded';
  /** Missing tools as `name`, missing input fields as `name.field`. */
  readonly missing: readonly string[];
}

export const ROUTING_OK: RoutingStatus = { state: 'ok', missing: [] };

/**
 * Property names of a native tool input schema. OpenCode 2 uses Effect schemas (`ast`), while a
 * JSON Schema is accepted too; anything else returns `undefined` so the caller skips field checks.
 */
export function nativeInputFields(input: unknown): readonly string[] | undefined {
  if (input === null || (typeof input !== 'object' && typeof input !== 'function')) return undefined;
  const value = input as {
    ast?: unknown;
    properties?: unknown;
    propertySignatures?: unknown;
  };
  const ast = (value.ast ?? value) as {
    properties?: unknown;
    propertySignatures?: unknown;
  };
  if (Array.isArray(ast.propertySignatures)) {
    const names = ast.propertySignatures
      .map((entry) => (entry !== null && typeof entry === 'object' ? (entry as { name?: unknown }).name : undefined))
      .filter((name): name is string => typeof name === 'string' && name.length > 0);
    return names;
  }
  if (ast.properties !== null && typeof ast.properties === 'object' && !Array.isArray(ast.properties)) {
    return Object.keys(ast.properties);
  }
  return undefined;
}

/** Compare one installed native tool with the contract it belongs to. */
export function nativeContractProblems(
  name: string,
  input: unknown,
  installed: boolean,
): string[] {
  if (!installed) return [name];
  const contract = NATIVE_TOOL_CONTRACT[name];
  const fields = nativeInputFields(input);
  if (contract === undefined || fields === undefined) return [];
  return contract.fields.filter((field) => !fields.includes(field)).map((field) => `${name}.${field}`);
}
