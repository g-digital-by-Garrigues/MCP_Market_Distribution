// Stub MCP for one question: what the n8n node does with an input that only the
// server's tool acts on. `evidence_create` takes `fileUrl` — with it the real tool
// downloads the file and uploads it, around its one REST call — and says so in its
// description, as the real GoCertius / EAD Enterprise Suite sources do.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const server = new Server(
  { name: 'test-mcp-server-only-input', version: '0.0.1' },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'evidence_create',
      description: 'Registers an evidence and returns its upload URL. Or pass `fileUrl` and the file is uploaded for you.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Title of the evidence.' },
          fileUrl: { type: 'string', description: 'Public HTTPS URL to download and upload.' },
        },
        required: ['title'],
      },
    },
    {
      name: 'evidence_get',
      description: 'Gets an evidence.',
      inputSchema: { type: 'object', properties: { evidenceId: { type: 'string' } }, required: ['evidenceId'] },
    },
    // No REST marker in the fixture: it is no operation of the node.
    { name: 'evidence_upload', description: 'Uploads a local file.', inputSchema: { type: 'object', properties: { fileUrl: { type: 'string' } } } },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async () => ({
  content: [{ type: 'text', text: 'ok' }],
}));

await server.connect(new StdioServerTransport());
