import { describeDropdown, nodeVersions, type NextDropdownDefault } from './retired-operations.js';
import type { N8nNodeSpec, N8nOperationSpec, N8nPinnedDefault } from './types.js';

// What node.ts.hbs needs in order to render a node with more than one version.
//
// n8n's light versioning: the node declares `version: [1, 2]`, and a property carrying
// `displayOptions.show['@version']` exists only on the versions listed. A dropdown
// cannot hide a single option per version, so a Resource or Operation dropdown whose
// list differs between versions is emitted once per distinct list, each copy scoped to
// its versions — n8n's own pattern for this. Dropdowns whose list is the same on every
// version are emitted once, unscoped, exactly as before.
//
// A dropdown preselects its first option unless the product's registry pins another
// one for that node version (N8nPinnedDefault). Two versions with the same list and
// different defaults are two dropdowns, for the same reason.
//
// The fragments that vary (`displayOptions` lines, the `'@version'` condition) are
// pre-rendered here as strings because Handlebars 4 mangles whitespace around an
// `{{#if}}` nested in an `{{#each}}` — the same reason `stubSuffix` exists.
//
// With no retired operation and no pinned default this returns the node as it has
// always been rendered: `version: 1`, one dropdown per resource, no '@version' anywhere.

/**
 * Where a user-key node signs in. node.ts.hbs posts the credential's User Key there
 * at the start of every run and uses the answer as the Bearer of every other call.
 */
export const USER_KEY_SIGN_IN = { method: 'POST', path: '/user-keys/session' } as const;

/**
 * An operation whose endpoint is the node's own sign-in endpoint.
 *
 * It cannot be sent as the REST call its annotation describes: the operation takes no
 * parameters, so the request would carry no key, and the API answers 401 — which is
 * what "Login Session" did from n8n from the release that added it (2.0.0) until
 * 2026-12. The sign-in it names has already happened when the node reaches it, so the
 * node answers with that session instead (node.ts.hbs, `meta.signIn`).
 *
 * Recognised by its endpoint, not by its name, and among retired operations too: a
 * node version that still offers one must keep answering the same way.
 */
export function isSignInOperation(
  authStyle: N8nNodeSpec['authStyle'],
  op: Pick<N8nOperationSpec, 'httpMethod' | 'httpUrlTemplate'>,
): boolean {
  return (
    authStyle === 'user-key' &&
    op.httpMethod === USER_KEY_SIGN_IN.method &&
    op.httpUrlTemplate === USER_KEY_SIGN_IN.path
  );
}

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
    /** The option it preselects. */
    default: string;
    /** Node versions it is shown on. */
    versions: number[];
    /** `default` comes from the registry, not from the option order. */
    pinned: boolean;
    /** The released value the pin says it takes the place of. */
    replaces?: string;
  }>;
  operationDropdowns: Array<{
    /** The lines between `type: 'options',` and `options: [`. */
    headLines: string;
    operations: N8nOperationSpec[];
    /** Resource it belongs to. Absent on a node with a flat Operation dropdown. */
    resource?: string;
    default: string;
    versions: number[];
    pinned: boolean;
    replaces?: string;
  }>;
  /**
   * Live operations followed by retired ones: what the field definitions and the
   * per-operation tables iterate. `versionShow` is '' for a live operation and
   * `'@version': [1], ` for a retired one. `signInSuffix` is `, signIn: true` for an
   * operation that is the node's own sign-in (isSignInOperation) and '' otherwise.
   */
  fieldOperations: Array<N8nOperationSpec & { versionShow: string; signInSuffix: string }>;
  /**
   * Some operation is the node's own sign-in. The template emits what answers it only
   * then, so a node without one is rendered exactly as before.
   */
  hasSignInOperation: boolean;
}

/** The part of a spec that decides what each node version offers. */
type VersionedSpec = Pick<N8nNodeSpec, 'operations' | 'resources' | 'retiredOperations' | 'pinnedDefaults'>;

type ResourceAt = { displayName: string; value: string; operations: N8nOperationSpec[] };

const byDisplayName = <T extends { displayName: string }>(a: T, b: T): number =>
  a.displayName.localeCompare(b.displayName, 'en');

// --- What an operation is called ---
//
// An operation has two names. In the Operation dropdown it sits under its resource,
// so n8n's guidelines want only the action there — "Create" under Evidence, not
// "Create Evidence" (rule @n8n/community-nodes/operation-name-repeats-resource). In
// the actions panel, and as the name a node takes on the canvas, no resource is in
// view, so that one keeps the object: `action`, from `actionLabel`.
//
// The dropdown keeps the whole name when it says more than verb + resource ("Create
// Evidence Group" under Evidence, "EM Search Evidence" under a manager), and when
// shortening it would leave two options of one resource with the same name.
//
// n8n stores an operation by its `value`, never by these names, so none of this can
// move what a saved workflow runs. It can move what a dropdown preselects, because
// that is its first option in alphabetical order: the released-defaults check
// (`droppedDefaults` in retired-operations.ts) is what would say so.

const ARTICLES: ReadonlySet<string> = new Set(['a', 'an', 'the']);

/** Lower-case singular words: "dossierEvidence" and "Dossier Evidences" give the same. */
function nameWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase())
    .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word))
    .filter((word) => !ARTICLES.has(word));
}

/** `name` without the resource, when all it says is an action on that resource. */
export function nameWithinResource(name: string, resource: string): string {
  const words = name.trim().split(/\s+/);
  if (words.length < 2) return name;
  const object = nameWords(words.slice(1).join(' ')).join(' ');
  return object !== '' && object === nameWords(resource).join(' ') ? words[0]! : name;
}

/** An operation with the name its `action` carries filled in. */
const withActionLabel = (op: N8nOperationSpec): N8nOperationSpec => ({
  ...op,
  actionLabel: op.actionLabel ?? op.displayName,
});

/** The operations of one resource, named as its dropdown shows them. */
export function namedWithinResource(resource: string, operations: readonly N8nOperationSpec[]): N8nOperationSpec[] {
  const short = operations.map((op) => nameWithinResource(op.displayName, resource));
  const uses = new Map<string, number>();
  for (const name of short) uses.set(name, (uses.get(name) ?? 0) + 1);
  return operations.map((op, i) => ({
    ...withActionLabel(op),
    displayName: uses.get(short[i]!) === 1 ? short[i]! : op.displayName,
  }));
}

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

/** The resources of a grouped node on one version, each with that version's operations. */
function resourcesOn(spec: VersionedSpec, version: number): ResourceAt[] {
  const list: ResourceAt[] = spec.resources!.map((r) => ({ ...r, operations: [...r.operations] }));
  for (const r of (spec.retiredOperations ?? []).filter((x) => x.lastVersion >= version)) {
    // build-node-spec refuses a retired operation without a resource on a grouped node.
    const res = r.resource!;
    let target = list.find((x) => x.value === res.value);
    if (!target) {
      target = { displayName: res.displayName, value: res.value, operations: [] };
      list.push(target);
    }
    target.operations.push(r.operation);
  }
  for (const r of list) r.operations = namedWithinResource(r.value, r.operations).sort(byDisplayName);
  return list.sort(byDisplayName);
}

/** The operations of a flat node on one version. No resource above them: whole names. */
function operationsOn(spec: VersionedSpec, version: number): N8nOperationSpec[] {
  return [
    ...spec.operations,
    ...(spec.retiredOperations ?? []).filter((r) => r.lastVersion >= version).map((r) => r.operation),
  ].map(withActionLabel);
}

/**
 * The pin in force for a dropdown on one node version: the one with the nearest
 * `lastVersion` at or above it, and failing that the one without a `lastVersion`.
 */
function pinOn(
  pins: readonly N8nPinnedDefault[],
  dropdown: 'resource' | 'operation',
  resource: string | undefined,
  version: number,
): N8nPinnedDefault | undefined {
  const reach = (p: N8nPinnedDefault): number => p.lastVersion ?? Number.POSITIVE_INFINITY;
  return pins
    .filter((p) => p.dropdown === dropdown && p.resource === resource && reach(p) >= version)
    .sort((a, b) => reach(a) - reach(b))[0];
}

/** What a dropdown preselects on one version: its pin, or its first option. */
function defaultOn(
  pins: readonly N8nPinnedDefault[],
  dropdown: 'resource' | 'operation',
  resource: string | undefined,
  version: number,
  values: readonly string[],
): { value: string; pinned: boolean; replaces?: string } {
  const pin = pinOn(pins, dropdown, resource, version);
  if (!pin) return { value: values[0]!, pinned: false };
  if (!values.includes(pin.value)) {
    // build-node-spec runs pinnedDefaultProblems first; reaching this is a caller that skipped it.
    throw new Error(
      `The ${describeDropdown(pin)} is pinned to '${pin.value}', which node version ${version} does not offer.`,
    );
  }
  return { value: pin.value, pinned: true, ...(pin.replaces ? { replaces: pin.replaces } : {}) };
}

/**
 * What is wrong with a product's pinned defaults, given the node they are for. Empty
 * when every pin names a dropdown the node has and an option that dropdown offers on
 * every version the pin covers.
 */
export function pinnedDefaultProblems(spec: VersionedSpec): string[] {
  const pins = spec.pinnedDefaults ?? [];
  const versions = nodeVersions(spec.retiredOperations);
  const latest = versions[versions.length - 1]!;
  const problems: string[] = [];
  for (const pin of pins) {
    const what = describeDropdown(pin);
    if (pin.lastVersion !== undefined && pin.lastVersion > latest) {
      problems.push(`the ${what} is pinned up to node version ${pin.lastVersion}, but the node only declares up to ${latest}`);
      continue;
    }
    if (!spec.resources) {
      if (pin.dropdown === 'resource' || pin.resource !== undefined) {
        problems.push(`the ${what} is pinned, but this node has a single Operation dropdown and no resources`);
        continue;
      }
    } else if (pin.dropdown === 'operation' && pin.resource === undefined) {
      problems.push(`an Operation dropdown is pinned to '${pin.value}' without naming its resource, and this node has one Operation dropdown per resource`);
      continue;
    }
    // Only on the versions where this pin is the one in force does its option have to exist.
    for (const v of versions.filter((x) => pinOn(pins, pin.dropdown, pin.resource, x) === pin)) {
      let values: string[] | undefined;
      if (!spec.resources) values = operationsOn(spec, v).map((o) => o.name);
      else if (pin.dropdown === 'resource') values = resourcesOn(spec, v).map((r) => r.value);
      else values = resourcesOn(spec, v).find((r) => r.value === pin.resource)?.operations.map((o) => o.name);
      if (!values) {
        problems.push(`the ${what} is pinned, but node version ${v} has no such resource`);
      } else if (!values.includes(pin.value)) {
        problems.push(`the ${what} is pinned to '${pin.value}', which node version ${v} does not offer`);
      }
    }
  }
  return problems;
}

/** Every dropdown of the view with what it preselects — what the guard and the gate compare. */
export function dropdownDefaults(view: NodeVersionView): NextDropdownDefault[] {
  return [
    ...view.resourceDropdowns.map((d) => ({
      dropdown: 'resource' as const,
      versions: d.versions,
      value: d.default,
      pinned: d.pinned,
      ...(d.replaces ? { replaces: d.replaces } : {}),
    })),
    ...view.operationDropdowns.map((d) => ({
      dropdown: 'operation' as const,
      ...(d.resource ? { resource: d.resource } : {}),
      versions: d.versions,
      value: d.default,
      pinned: d.pinned,
      ...(d.replaces ? { replaces: d.replaces } : {}),
    })),
  ];
}

export function buildNodeVersionView(spec: N8nNodeSpec): NodeVersionView {
  const retired = spec.retiredOperations ?? [];
  const pins = spec.pinnedDefaults ?? [];
  const versions = nodeVersions(retired);
  const latest = versions[versions.length - 1]!;

  const signInSuffix = (op: N8nOperationSpec): string =>
    isSignInOperation(spec.authStyle, op) ? ', signIn: true' : '';
  const fieldOperations = [
    ...spec.operations.map((op) => ({ ...op, versionShow: '', signInSuffix: signInSuffix(op) })),
    ...retired.map((r) => ({
      ...r.operation,
      versionShow: `${versionCondition(versions.filter((v) => v <= r.lastVersion))}, `,
      signInSuffix: signInSuffix(r.operation),
    })),
  ];
  const hasSignInOperation = fieldOperations.some((op) => op.signInSuffix !== '');

  const resourceHead = (resource: string, scope: string): string =>
    `        noDataExpression: true,\n        displayOptions: { show: { ${scope}resource: ['${resource}'] } },\n`;

  if (versions.length === 1) {
    const only = (dropdown: 'resource' | 'operation', resource: string | undefined, values: string[]) => {
      const { value, ...rest } = defaultOn(pins, dropdown, resource, 1, values);
      return { default: value, versions: [1], ...rest };
    };
    const resources = spec.resources ? resourcesOn(spec, 1) : undefined;
    const flat = operationsOn(spec, 1);
    return {
      versionLiteral: '1',
      codexNodeVersion: '1.0',
      defaultVersionLine: '',
      retiredHeaderLine: '',
      resourceDropdowns: resources
        ? [
            {
              displayOptionsLine: '',
              options: resources.map(({ displayName, value }) => ({ displayName, value })),
              ...only('resource', undefined, resources.map((r) => r.value)),
            },
          ]
        : [],
      operationDropdowns: resources
        ? resources.map((r) => ({
            headLines: resourceHead(r.value, ''),
            operations: r.operations,
            resource: r.value,
            ...only('operation', r.value, r.operations.map((o) => o.name)),
          }))
        : [
            {
              headLines: '',
              operations: flat,
              ...only('operation', undefined, flat.map((o) => o.name)),
            },
          ],
      fieldOperations,
      hasSignInOperation,
    };
  }

  const isScoped = (vs: readonly number[]): boolean => vs.length !== versions.length;
  const scopeOf = (vs: readonly number[]): string => (isScoped(vs) ? `${versionCondition(vs)}, ` : '');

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
    hasSignInOperation,
  };

  if (!spec.resources) {
    // Flat node: one Operation dropdown per distinct list and default.
    const lists = groupVersions(
      versions,
      (v) => {
        const operations = operationsOn(spec, v);
        return { operations, ...defaultOn(pins, 'operation', undefined, v, operations.map((o) => o.name)) };
      },
      (d) => `${d.operations.map((o) => o.name).join('|')}#${d.value}`,
    );
    view.operationDropdowns = lists.map((g) => ({
      headLines: isScoped(g.versions)
        ? `        displayOptions: { show: { ${versionCondition(g.versions)} } },\n`
        : '',
      operations: g.value.operations,
      default: g.value.value,
      versions: g.versions,
      pinned: g.value.pinned,
      ...(g.value.replaces ? { replaces: g.value.replaces } : {}),
    }));
    return view;
  }

  // Resource-grouped node: the resources, and each resource's operations, per version.
  const resourcesAt = new Map<number, ResourceAt[]>();
  for (const v of versions) resourcesAt.set(v, resourcesOn(spec, v));

  view.resourceDropdowns = groupVersions(
    versions,
    (v) => {
      const list = resourcesAt.get(v)!;
      return { list, ...defaultOn(pins, 'resource', undefined, v, list.map((r) => r.value)) };
    },
    (d) => `${d.list.map((r) => r.value).join('|')}#${d.value}`,
  ).map((g) => ({
    displayOptionsLine: isScoped(g.versions)
      ? `        displayOptions: { show: { ${versionCondition(g.versions)} } },\n`
      : '',
    options: g.value.list.map(({ displayName, value }) => ({ displayName, value })),
    default: g.value.value,
    versions: g.versions,
    pinned: g.value.pinned,
    ...(g.value.replaces ? { replaces: g.value.replaces } : {}),
  }));

  const everyResource = new Map<string, string>();
  for (const list of resourcesAt.values()) for (const r of list) everyResource.set(r.value, r.displayName);
  const ordered = [...everyResource].map(([value, displayName]) => ({ value, displayName })).sort(byDisplayName);
  for (const { value } of ordered) {
    const lists = groupVersions(
      versions,
      (v) => {
        const operations = resourcesAt.get(v)!.find((r) => r.value === value)?.operations;
        if (!operations) return undefined;
        return { operations, ...defaultOn(pins, 'operation', value, v, operations.map((o) => o.name)) };
      },
      (d) => `${d.operations.map((o) => o.name).join('|')}#${d.value}`,
    );
    for (const g of lists) {
      view.operationDropdowns.push({
        headLines: resourceHead(value, scopeOf(g.versions)),
        operations: g.value.operations,
        resource: value,
        default: g.value.value,
        versions: g.versions,
        pinned: g.value.pinned,
        ...(g.value.replaces ? { replaces: g.value.replaces } : {}),
      });
    }
  }
  return view;
}
