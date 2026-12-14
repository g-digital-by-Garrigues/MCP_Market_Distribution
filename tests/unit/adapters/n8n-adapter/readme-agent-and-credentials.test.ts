import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { generateN8nNode } from '../../../../src/adapters/n8n-adapter/generate-n8n-node.js';
import type { N8nNodeSpec, N8nOperationSpec } from '../../../../src/adapters/n8n-adapter/types.js';
import { oauth2NodeSpec } from '../../../helpers/n8n-oauth2-spec.js';

// The connector README is the front page of the node's repository and the page the
// credential's documentation link opens. Two of its sections were written once, for
// GoCertius and the Suite, and rendered unchanged for every product:
//
//  - the AI-agent lines promised "dossier certification" and told the agent to poll
//    after `evidence_seal` and `dossier_certify`. EAD Factory has neither, and its own
//    asynchronous operation, `evidence_group_close`, was not named;
//  - the "Credentials" section called EAD Factory's credential "EAD Factory API" (n8n
//    shows "EAD Factory OAuth2 API") and listed `API Base URL` alone, because the four
//    fields a user fills in come from n8n's own OAuth2 form.
//
// Both now follow what the node has. For GoCertius and the Suite the text is the one
// they have always carried: their published repositories must stay byte-identical.

async function renderReadme(spec: N8nNodeSpec): Promise<string> {
  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'readme-agent-'));
  try {
    await generateN8nNode({ spec, outputDir });
    return await fs.readFile(path.join(outputDir, 'README.md'), 'utf8');
  } finally {
    await fs.rm(outputDir, { recursive: true, force: true });
  }
}

const op = (name: string): N8nOperationSpec => ({
  name,
  displayName: name,
  description: `${name}.`,
  httpMethod: 'POST',
  httpUrlTemplate: `/${name}`,
  properties: [],
});

const withOperations = (names: string[], extra: Partial<N8nNodeSpec> = {}): N8nNodeSpec => ({
  ...oauth2NodeSpec(),
  operations: names.map(op),
  ...extra,
});

const coverageLine = (readme: string): string =>
  readme.split('\n').find((l) => l.startsWith('For AI-driven automation'))!;
const asyncLine = (readme: string): string | undefined =>
  readme.split('\n').find((l) => l.startsWith('Async operations:'));

describe('README — the AI-agent lines name what the node has', () => {
  it('GoCertius and the Suite keep the text they have always carried', async () => {
    const shared = [
      'evidence_create',
      'evidence_seal',
      'notification_request_create',
      'activate_signature_request',
      'dossier_certify',
    ];
    const suite = await renderReadme(withOperations(shared));
    expect(coverageLine(suite)).toBe(
      'For AI-driven automation, configure an **n8n AI Agent node** with the following system prompt. It covers all lifecycle workflows: evidence creation, certified notifications, signature processes, dossier certification.',
    );
    expect(asyncLine(suite)).toBe(
      'Async operations: after evidence_seal, dossier_certify, signature activation — poll the corresponding list/status tool until the terminal state is reached before proceeding.',
    );

    const gocertius = await renderReadme(withOperations([...shared, 'chat_create'], { hasChat: true }));
    expect(coverageLine(gocertius)).toContain(
      'evidence creation, certified notifications, signature processes, dossier certification, and certified chats.',
    );
    expect(asyncLine(gocertius)).toContain(
      'after evidence_seal, dossier_certify, signature activation, and chat certification — poll',
    );
  });

  it('EAD Factory is told about its own asynchronous operation, and not about dossiers', async () => {
    const readme = await renderReadme(
      withOperations([
        'evidence_group_evidence_register',
        'evidence_group_close',
        'notification_request_create',
        'activate_signature_request',
      ]),
    );
    expect(coverageLine(readme)).toContain(
      'It covers all lifecycle workflows: evidence creation, certified notifications, signature processes.',
    );
    expect(asyncLine(readme)).toBe(
      'Async operations: after evidence_group_close, signature activation — poll the corresponding list/status tool until the terminal state is reached before proceeding.',
    );
    for (const absent of ['dossier', 'evidence_seal']) expect(readme).not.toContain(absent);
  });

  it('says nothing about polling when the node has no operation that needs it', async () => {
    const readme = await renderReadme(withOperations(['evidence_create', 'evidence_list']));
    expect(coverageLine(readme)).toMatch(/It covers all lifecycle workflows: evidence creation\.$/);
    expect(asyncLine(readme)).toBeUndefined();
    // The snippet stays one block: the line before runs straight into the next.
    expect(readme).toContain('always use values returned by previous tool calls.\nFile uploads:');
  });

  it('drops the coverage sentence instead of ending it in a colon', async () => {
    const readme = await renderReadme(withOperations(['widget_get']));
    expect(coverageLine(readme)).toBe(
      'For AI-driven automation, configure an **n8n AI Agent node** with the following system prompt.',
    );
  });
});

describe('README — the Credentials section documents the form n8n shows', () => {
  const oauth2Fields = [
    { displayName: 'Access Token URL', isSecret: false, isRequired: true, description: 'Token endpoint URL.' },
    { displayName: 'Client ID', isSecret: false, isRequired: true, description: 'Client ID.' },
    { displayName: 'Client Secret', isSecret: true, isRequired: true },
    { displayName: 'Scope', isSecret: false, isRequired: false, description: 'Optional scope.' },
  ];

  it('names the OAuth2 credential as n8n does and lists the fields the user fills in', async () => {
    const readme = await renderReadme({ ...oauth2NodeSpec(), oauth2Fields });
    expect(readme).toContain('This node requires a "EAD Factory OAuth2 API" credential with the following fields:');
    const table = readme.slice(readme.indexOf('| Field |'), readme.indexOf('> **Need credentials?**'));
    expect(table.trimEnd().split('\n').slice(2).map((row) => row.replace(/^\| `API Base URL` \|.*$/, 'API Base URL row'))).toEqual([
      'API Base URL row',
      '| `Access Token URL` | Token endpoint URL. | yes | no |',
      '| `Client ID` | Client ID. | yes | no |',
      '| `Client Secret` | — | yes | yes |',
      '| `Scope` | Optional scope. | no | no |',
    ]);
  });

  it('adds no row and no blank line when the spec carries no OAuth2 fields', async () => {
    const readme = await renderReadme(oauth2NodeSpec());
    expect(readme).toMatch(/\| `API Base URL` \|[^\n]*\| no \| no \|\n> \*\*Need credentials\?\*\*/);
  });

  it('keeps calling a user-key credential "<product> API"', async () => {
    const readme = await renderReadme({
      ...oauth2NodeSpec(),
      authStyle: 'user-key',
      credentialClassName: 'EadFactoryApi',
      credentialParamName: 'eadFactoryApi',
      credentials: [
        { envName: 'MCP_AUTH_USER_KEY', propName: 'userKey', displayName: 'User Key', isSecret: true, isRequired: true },
      ],
    });
    expect(readme).toContain('This node requires a "EAD Factory API" credential with the following fields:');
    expect(readme).not.toContain('OAuth2 API');
  });
});
