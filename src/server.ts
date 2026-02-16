import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import {
  toolDefinitions,
  hashlineReadSchema,
  hashlineEditSchema,
  handleHashlineRead,
  handleHashlineEdit
} from './tools.js';

let server: Server | null = null;

export async function createMcpServer(): Promise<Server> {
  server = new Server(
    {
      name: 'hashline-mcp',
      version: '1.0.0'
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: toolDefinitions };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;

    try {
      let result: object;

      switch (name) {
        case 'hashline_read': {
          const input = hashlineReadSchema.parse(args);
          result = await handleHashlineRead(input);
          break;
        }
        case 'hashline_edit': {
          const input = hashlineEditSchema.parse(args);
          result = await handleHashlineEdit(input);
          break;
        }
        default:
          return {
            content: [{ type: 'text', text: `Unknown tool: ${name}` }],
            isError: true
          };
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return {
        content: [{ type: 'text', text: `Error: ${message}` }],
        isError: true
      };
    }
  });

  return server;
}

export async function startServer(): Promise<void> {
  const mcpServer = await createMcpServer();

  console.error('Hashline MCP server starting...');

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);

  console.error('Hashline MCP server running');
}

export async function stopServer(): Promise<void> {
  if (server) {
    await server.close();
    server = null;
  }
}
