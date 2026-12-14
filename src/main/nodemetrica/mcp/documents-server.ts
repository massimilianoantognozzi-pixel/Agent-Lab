import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { readRoots, resolveProject } from './project-roots';
import { failure, pointToAgentLabResources, ServerLifetime, startStdioServer, textResult } from './stdio-server';

import { generateProjectDocuments, requestSchema } from '@/agent/tools/project-documents';

/**
 * MCP server (stdio) for the NodeMetrica engine: Word, PDF and Excel created and verified in Docker,
 * with the same code as Agent-Lab's own `documents---generate` tool. Free and local.
 */
export const createDocumentsServer = (roots: string[], lifetime = new ServerLifetime()) => {
  const server = new McpServer({ name: 'agent-lab-documenti', version: '1.0.0' });
  server.registerTool(
    'crea_documenti',
    {
      description:
        'Create and verify Word (docx), PDF and Excel (xlsx) files in a NEW folder of the project, locally in Docker. ' +
        'Pass the absolute project folder in "progetto". Send all requested formats together. On failure correct the input and retry.',
      inputSchema: { progetto: z.string().min(1).max(400).describe('Absolute path of the project folder.'), ...requestSchema.shape },
    },
    lifetime.track(async ({ progetto, ...request }, signal) => {
      try {
        const project = await resolveProject(progetto, roots);
        const report = await generateProjectDocuments(project, requestSchema.parse(request), signal);
        return textResult({
          stato: report.status,
          cartella: report.output,
          file: report.files,
          pagine: report.pages,
          controlli: report.checks,
          anteprime: report.previews,
          ricevuta: report.output + '/receipt.json',
        });
      } catch (error) {
        return failure(error);
      }
    }),
  );
  return server;
};

const main = async () => {
  pointToAgentLabResources(__dirname);
  const lifetime = new ServerLifetime();
  await startStdioServer(createDocumentsServer(readRoots(process.argv.slice(2)), lifetime), lifetime);
};

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`agent-lab-documenti: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  });
}
