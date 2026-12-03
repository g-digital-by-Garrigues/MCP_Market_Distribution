import { nodeVersions } from './retired-operations.js';
import type { N8nNodeSpec, N8nOperationSpec } from './types.js';

// What node.ts.hbs needs in order to render a node with more than one version.
//
// n8n's light versioning: the node declares `version: [1, 2]`, and a property carrying
// `displayOptions.show['@version']` exists only on the versions listed. A dropdown
// cannot hide a single option per version, so a Resource or Operation dropdown whose
// list differs between versions is emitted once per distinct list, each copy scoped to
// its versions — n8n's own pattern for this. Dropdowns whose list is the same on every
// version are emitted once, unscoped, exactly as before.
//
// The fragments that vary (`displayOptions` lines, the `'@version'` condition) are
// pre-rendered here as strings because Handlebars 4 mangles whitespace around an
// `{{#if}}` nested in an `{{#each}}` — the same reason `stubSuffix` exists.
//
// With no retired operation this returns the node as it has always been rendered:
// `version: 1`, one dropdown per resource, no '@version' anywhere.

export interface NodeVersionView {
  /** The literal after `version:` — `1`, or `[1, 2]`. */
  versionLiteral: string;
  /** `defaultVersion` line (with its leading newline), or '' for a single version. */
  defaultVersionLine: string;
  /**
   * `nodeVersion` of the codex file. n8n: "should have the same value as the version
   * parameter in your main node file" — for a node with several versions, its review
   * asked for the latest one ("2.0" for `version: [1, 2]`, GoCertius 2.1.2).
   */
  codexNodeVersion: string;
  /** Header-comment line naming the retired operations, or ''. */
  retiredHeaderLine: string;
  /** Resource dropdowns. Empty for a node with a flat Operation dropdown. */
  resourceDropdowns: Array<{
    displayOptionsLine: string;
    options: Array<{ displayName: string; value: string }>;
  }>;
  operationDropdowns: Array<{
    /** The lines between `type: 'options',` and `options: [`. */
    headLines: string;
    operations: N8nOperationSpec[];
  }>;
  /**
   * Live operations followed by retired ones: what the field definitions and the
   * per-operation tables iterate. `versionShow` is '' for a live operation and
   * `'@version': [1], ` for a retired one.
   */
  fieldOperations: Array<N8nOperationSpec & { versionShow: string }>;
}

const byDisplayName = <T extends { displayName: string }>(a: T, b: T): number =>
  a.displayName.localeCompare(b.displayName, 'en');

const versionCondition = (versions: readonly number[]): string => `'@version': [${versions.join(', ')}]`;

/** Consecutive runs of versions that share the same key, in ascending order. */
function groupVersions<T>(
  versions: readonly number[],
  at: (version: number) => T | undefined,
  keyOf: (value: T) => string,
): Array<{ versions: number[]; value: T }> {
  const groups: Array<{ versions: number[]; value: T; key: string }> = [];
  for (const v of versions) {
    const value = at(v);
    if (value === undefined) continue;
    const key = keyOf(value);
    const last = groups[groups.length - 1];
    if (last && last.key === key && last.versions[last.versions.length - 1] === v - 1) {
      last.versions.push(v);
    } else {
      groups.push({ versions: [v], value, key });
    }
  }
  return groups.map(({ versions: vs, value }) => ({ versions: vs, value }));
}

export function buildNodeVersionView(spec: N8nNodeSpec): NodeVersionView {
  const retired = spec.retiredOperations ?? [];
  const versions = nodeVersions(retired);
  const latest = versions[versions.length - 1]!;

  const fieldOperations = [
    ...spec.operations.map((op) => ({ ...op, versionShow: '' })),
    ...retired.map((r) => ({
      ...r.operation,
      versionShow: `${versionCondition(versions.filter((v) => v <= r.lastVersion))}, `,
    })),
  ];

  const resourceHead = (resource: string, scope: string): string =>
    `        noDataExpression: true,\n        displayOptions: { show: { ${scope}resource: ['${resource}'] } },\n`;

  if (versions.length === 1) {
    return {
      versionLiteral: '1',
      codexNodeVersion: '1.0',
      defaultVersionLine: '',
      retiredHeaderLine: '',
      resourceDropdowns: spec.resources
        ? [{ displayOptionsLine: '', options: spec.resources.map(({ displayName, value }) => ({ displayName, value })) }]
        : [],
      operationDropdowns: spec.resources
        ? spec.resources.map((r) => ({ headLines: resourceHead(r.value, ''), operations: r.operations }))
        : [{ headLines: '', operations: spec.operations }],
      fieldOperations,
    };
  }

  const isScoped = (vs: readonly number[]): boolean => vs.length !== versions.length;
  const scopeOf = (vs: readonly number[]): string => (isScoped(vs) ? `${versionCondition(vs)}, ` : '');
  const retiredAt = (v: number) => retired.filter((r) => r.lastVersion >= v);

  const view: NodeVersionView = {
    versionLiteral: `[${versions.join(', ')}]`,
    codexNodeVersion: `${latest}.0`,
    defaultVersionLine: `\n    defaultVersion: ${latest},`,
    retiredHeaderLine:
      `// Retired operations, kept on the node versions that had them: ` +
      `${retired.map((r) => `${r.operation.name} (up to v${r.lastVersion})`).join(', ')}\n`,
    resourceDropdowns: [],
    operationDropdowns: [],
    fieldOperations,
  };

  if (!spec.resources) {
    // Flat node: one Operation dropdown per distinct list.
    const lists = groupVersions(
      versions,
      (v) => [...spec.operations, ...retiredAt(v).map((r) => r.operation)],
      (ops) => ops.map((o) => o.name).join('|'),
    );
    view.operationDropdowns = lists.map((g) => ({
      headLines: isScoped(g.versions)
        ? `        displayOptions: { show: { ${versionCondition(g.versions)} } },\n`
        : '',
      operations: g.value,
    }));
    return view;
  }

  // Resource-grouped node: the resources, and each resource's operations, per version.
  type ResourceAt = { displayName: string; value: string; operations: N8nOperationSpec[] };
  const resourcesAt = new Map<number, ResourceAt[]>();
  for (const v of versions) {
    const list: ResourceAt[] = spec.resources.map((r) => ({ ...r, operations: [...r.operations] }));
    for (const r of retiredAt(v)) {
      // build-node-spec refuses a retired operation without a resource on a grouped node.
      const res = r.resource!;
      let target = list.find((x) => x.value === res.value);
      if (!target) {
        target = { displayName: res.displayName, value: res.value, operations: [] };
        list.push(target);
      }
      target.operations.push(r.operation);
    }
    for (const r of list) r.operations.sort(byDisplayName);
    resourcesAt.set(v, list.sort(byDisplayName));
  }

  view.resourceDropdowns = groupVersions(
    versions,
    (v) => resourcesAt.get(v),
    (list) => list.map((r) => r.value).join('|'),
  ).map((g) => ({
    displayOptionsLine: isScoped(g.versions)
      ? `        displayOptions: { show: { ${versionCondition(g.versions)} } },\n`
      : '',
    options: g.value.map(({ displayName, value }) => ({ displayName, value })),
  }));

  const everyResource = new Map<string, string>();
  for (const list of resourcesAt.values()) for (const r of list) everyResource.set(r.value, r.displayName);
  const ordered = [...everyResource].map(([value, displayName]) => ({ value, displayName })).sort(byDisplayName);
  for (const { value } of ordered) {
    const lists = groupVersions(
      versions,
      (v) => resourcesAt.get(v)!.find((r) => r.value === value)?.operations,
      (ops) => ops.map((o) => o.name).join('|'),
    );
    for (const g of lists) {
      view.operationDropdowns.push({ headLines: resourceHead(value, scopeOf(g.versions)), operations: g.value });
    }
  }
  return view;
}
