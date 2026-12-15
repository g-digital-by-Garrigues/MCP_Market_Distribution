// Stub MCP for one question: what the n8n node build does when a text of the node
// sends its reader to a tool the node does not have. `case_file_list` recommends
// `session_info` in its description and `evidence_upload` in a field's description —
// as the real GoCertius / EAD Enterprise Suite sources did until 2026-12-15.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'test-mcp-dead-end', version: '0.0.1' },
  { capabilities: { tools: {} } },
);

const noInput = { type: 'object', properties: {} };

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'profile_get', description: 'Get the profile of the authenticated user.', inputSchema: noInput },
    { name: 'session_info', description: 'Describe the authenticated session.', inputSchema: noInput },
    { name: 'evidence_upload', description: 'Upload a local file as evidence, in one step.', inputSchema: noInput },
    {
      name: 'evidence_upload_url_create',
      description: 'Create an upload URL for an evidence.',
      inputSchema: { type: 'object', properties: { evidenceId: { type: 'string' } }, required: ['evidenceId'] },
    },
    {
      name: 'case_file_list',
      description: 'List case files. Pass userId (from session_info) to scope the list. See evidence_upload_url_create.',
      inputSchema: {
        type: 'object',
        properties: {
          userId: { type: 'string' },
          status: { type: 'string', description: 'CLOSED refuses new evidences (evidence_upload) until reopened.' },
        },
        required: ['userId'],
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: 'ok' }],
}));

await server.connect(new StdioServerTransport());
