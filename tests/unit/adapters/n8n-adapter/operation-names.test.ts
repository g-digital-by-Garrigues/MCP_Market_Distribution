import { describe, expect, it } from 'vitest';
import {
  buildNodeVersionView,
  dropdownDefaults,
  namedWithinResource,
  nameWithinResource,
} from '../../../../src/adapters/n8n-adapter/version-view.js';
import type { N8nNodeSpec, N8nOperationSpec } from '../../../../src/adapters/n8n-adapter/types.js';

// n8n's guidelines (rule @n8n/community-nodes/operation-name-repeats-resource): under
// its resource, the Operation dropdown names the action — "Create", not "Create
// Evidence". The name that keeps the object is the one shown where no resource is in
// view: `action`, in the actions panel and on the canvas.

function op(name: string, displayName: string, actionLabel?: string): N8nOperationSpec {
  return {
    name,
    displayName,
    ...(actionLabel ? { actionLabel } : {}),
    description: `${displayName}.`,
    httpMethod: 'GET',
    httpUrlTemplate: `/things/${name}`,
    properties: [],
  };
}

function spec(resources: N8nNodeSpec['resources'], operations: N8nOperationSpec[]): N8nNodeSpec {
  return {
    packageName: '@g-digital/n8n-nodes-test',
    sourceMcpPackageName: '@g-digital/mcp-test',
    version: '1.0.0',
    className: 'Test',
    displayName: 'Test',
    description: 'Test connector for n8n.',
    nodeName: 'test',
    paramName: 'test',
    resourceDisplayName: 'Test',
    credentialClassName: 'TestApi',
    credentialParamName: 'testApi',
    sourceRepoUrl: 'https://github.com/test/test',
    credentialAcquisitionUrl: 'https://example.com/get-an-account',
    author: { name: 'g-digital by Garrigues', email: 'g-digital@garrigues.com' },
    authStyle: 'user-key',
    defaultApiBaseUrl: 'https://api.example.com',
    credentials: [
      { envName: 'MCP_AUTH_USER_KEY', propName: 'userKey', displayName: 'User Key', isSecret: true, isRequired: true },
    ],
    operations,
    ...(resources ? { resources } : {}),
  };
}

describe('nameWithinResource', () => {
  it('drops the resource when the name is an action on exactly that resource', () => {
    expect(nameWithinResource('Create Evidence', 'evidence')).toBe('Create');
    expect(nameWithinResource('Get Case File', 'caseFile')).toBe('Get');
    // Plural, article and slug spelling do not hide the match.
    expect(nameWithinResource('List Evidences', 'evidence')).toBe('List');
    expect(nameWithinResource('List Dossier Evidences', 'dossierEvidence')).toBe('List');
    expect(nameWithinResource('Get the Profile', 'profile')).toBe('Get');
    expect(nameWithinResource('List Use Cases', 'useCase')).toBe('List');
  });

  it('keeps a name that says more than verb + resource', () => {
    expect(nameWithinResource('Create Evidence Group', 'evidence')).toBe('Create Evidence Group');
    expect(nameWithinResource('Get Download URL', 'evidence')).toBe('Get Download URL');
    expect(nameWithinResource('List by User', 'dossier')).toBe('List by User');
    // A multi-manager name leads with the manager's initials, not with the verb.
    expect(nameWithinResource('EM Search Evidence', 'evidence')).toBe('EM Search Evidence');
  });

  it('keeps a one-word name, and never singularises a word into another one', () => {
    expect(nameWithinResource('Login', 'session')).toBe('Login');
    // "address" is not the plural of "addres"; "Access" not of "Acces".
    expect(nameWithinResource('Get Address', 'addres')).toBe('Get Address');
  });
});

describe('namedWithinResource', () => {
  it('shortens each name and keeps the whole one as the action label', () => {
    const named = namedWithinResource('evidence', [op('evidence_create', 'Create Evidence'), op('evidence_get', 'Get Evidence')]);
    expect(named.map((o) => [o.name, o.displayName, o.actionLabel])).toEqual([
      ['evidence_create', 'Create', 'Create Evidence'],
      ['evidence_get', 'Get', 'Get Evidence'],
    ]);
  });

  it('keeps the whole names when shortening would leave two options called the same', () => {
    // Two operations that both read "List" under one resource: the dropdown would show
    // the same word twice and nobody could tell them apart.
    const named = namedWithinResource('dossierEvidence', [
      op('dossier_evidence_list', 'List Dossier Evidences'),
      op('dossier_evidence_list_all', 'List Dossier Evidence'),
      op('dossier_evidence_get', 'Get Dossier Evidence'),
    ]);
    expect(named.map((o) => o.displayName)).toEqual(['List Dossier Evidences', 'List Dossier Evidence', 'Get']);
  });

  it("does not overwrite an action label the spec builder already chose", () => {
    // Multi-manager products: the dropdown carries the initials, the action does not.
    const named = namedWithinResource('evidence', [
      op('evidence_case_file_relationship_assign', 'EM Assign Case File Relationship', 'Assign Case File Relationship'),
    ]);
    expect(named[0]!.displayName).toBe('EM Assign Case File Relationship');
    expect(named[0]!.actionLabel).toBe('Assign Case File Relationship');
  });
});

describe('the dropdowns a node is rendered with', () => {
  const evidenceCreate = op('evidence_create', 'Create Evidence');
  const evidenceGet = op('evidence_get', 'Get Evidence');
  const evidenceGroup = op('evidence_group_create', 'Create Evidence Group');
  const caseFileUpdate = op('case_file_update', 'Update Case File');
  const caseFileCreate = op('case_file_create', 'Create Case File');

  it('names operations within their resource and keeps the options in alphabetical order of what is shown', () => {
    const view = buildNodeVersionView(
      spec(
        [
          { value: 'caseFile', displayName: 'Case File', operations: [caseFileCreate, caseFileUpdate] },
          { value: 'evidence', displayName: 'Evidence', operations: [evidenceCreate, evidenceGroup, evidenceGet] },
        ],
        [caseFileCreate, caseFileUpdate, evidenceCreate, evidenceGroup, evidenceGet],
      ),
    );
    const shown = Object.fromEntries(
      view.operationDropdowns.map((d) => [d.resource, d.operations.map((o) => `${o.displayName} | ${o.actionLabel}`)]),
    );
    expect(shown).toEqual({
      caseFile: ['Create | Create Case File', 'Update | Update Case File'],
      // n8n wants options sorted by the name shown: "Create", "Create Evidence Group", "Get".
      evidence: ['Create | Create Evidence', 'Create Evidence Group | Create Evidence Group', 'Get | Get Evidence'],
    });
  });

  it('does not move what a dropdown preselects when the first option is still the first', () => {
    // n8n stores an operation by its value; the names only decide the order, and the
    // order decides the default. "Create Evidence" < "Get Evidence" and "Create" < "Get".
    const grouped = spec(
      [{ value: 'evidence', displayName: 'Evidence', operations: [evidenceCreate, evidenceGet] }],
      [evidenceCreate, evidenceGet],
    );
    expect(dropdownDefaults(buildNodeVersionView(grouped)).find((d) => d.dropdown === 'operation')?.value).toBe('evidence_create');
  });

  it('leaves a flat node its whole names: there is no resource above them to repeat', () => {
    const view = buildNodeVersionView(spec(undefined, [evidenceCreate, evidenceGet]));
    expect(view.operationDropdowns[0]!.operations.map((o) => [o.displayName, o.actionLabel])).toEqual([
      ['Create Evidence', 'Create Evidence'],
      ['Get Evidence', 'Get Evidence'],
    ]);
  });
});
