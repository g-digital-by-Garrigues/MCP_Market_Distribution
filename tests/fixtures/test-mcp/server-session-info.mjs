// Stub MCP with the three tools that matter for one question: what the n8n node
// offers when two tools declare the SAME REST call. `profile_get` and `session_info`
// both carry `GET /profile` in the real GoCertius / EAD Enterprise Suite sources.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'test-mcp-session-info', version: '0.0.1' },
  { capabilities: { tools: {} } },
);

const noInput = { type: 'object', properties: {} };

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'profile_get', description: 'Get the profile of the authenticated user.', inputSchema: noInput },
    { name: 'session_info', description: 'Describe the authenticated session.', inputSchema: noInput },
    {
      name: 'case_file_create',
      description: 'Create a case file.',
      inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: 'ok' }],
}));

await server.connect(new StdioServerTransport());
