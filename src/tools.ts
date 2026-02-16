import { z } from 'zod';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// --- Hashing ---

function hashLine(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex').substring(0, 2);
}

function tagLines(lines: string[]): TaggedLine[] {
  return lines.map((content, i) => ({
    line: i + 1,
    hash: hashLine(content),
    content
  }));
}

interface TaggedLine {
  line: number;
  hash: string;
  content: string;
}

function formatTaggedLines(tagged: TaggedLine[]): string {
  return tagged.map(t => `${t.line}:${t.hash}|${t.content}`).join('\n');
}

/** Parse a "line:hash" reference, e.g. "12:a3" */
function parseRef(ref: string): { line: number; hash: string } {
  const match = ref.match(/^(\d+):([0-9a-f]{2})$/i);
  if (!match) throw new Error(`Invalid line reference "${ref}" — expected format "line:hash" (e.g. "12:a3")`);
  return { line: parseInt(match[1], 10), hash: match[2].toLowerCase() };
}

function resolveRef(ref: string, tagged: TaggedLine[]): number {
  const { line, hash } = parseRef(ref);
  const entry = tagged.find(t => t.line === line);
  if (!entry) throw new Error(`Line ${line} does not exist (file has ${tagged.length} lines)`);
  if (entry.hash !== hash.toLowerCase()) {
    throw new Error(
      `Hash mismatch at line ${line}: expected "${hash}", got "${entry.hash}". ` +
      `File may have changed since last read. Re-read the file and retry.`
    );
  }
  return line;
}

function resolvePath(filePath: string): string {
  return path.resolve(filePath);
}

// --- Schemas ---

export const hashlineReadSchema = z.object({
  path: z.string().describe('Absolute or relative file path to read'),
  range: z.object({
    start: z.number().int().positive().describe('Start line (1-indexed, inclusive)'),
    end: z.number().int().positive().describe('End line (1-indexed, inclusive)')
  }).optional().describe('Optional line range to read. Omit to read the entire file.')
});

const editOperationSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('replace'),
    target: z.string().describe('Line reference "line:hash" (e.g. "12:a3")'),
    end_target: z.string().optional().describe('End line reference for range replace (inclusive). Omit to replace a single line.'),
    content: z.string().describe('New content to replace with (may be multiple lines)')
  }),
  z.object({
    type: z.literal('insert_after'),
    target: z.string().describe('Line reference to insert after'),
    content: z.string().describe('Content to insert (may be multiple lines)')
  }),
  z.object({
    type: z.literal('insert_before'),
    target: z.string().describe('Line reference to insert before'),
    content: z.string().describe('Content to insert (may be multiple lines)')
  }),
  z.object({
    type: z.literal('delete'),
    target: z.string().describe('Line reference to delete'),
    end_target: z.string().optional().describe('End line reference for range delete (inclusive). Omit to delete a single line.')
  })
]);

export const hashlineEditSchema = z.object({
  path: z.string().describe('Absolute or relative file path to edit'),
  operations: z.array(editOperationSchema).min(1).describe('Edit operations to apply. Applied bottom-to-top to preserve line references.')
});

export type HashlineReadInput = z.infer<typeof hashlineReadSchema>;
export type HashlineEditInput = z.infer<typeof hashlineEditSchema>;

// --- Handlers ---

export async function handleHashlineRead(input: HashlineReadInput): Promise<object> {
  const resolved = resolvePath(input.path);

  if (!fs.existsSync(resolved)) {
    return { error: `File not found: ${resolved}` };
  }

  const raw = fs.readFileSync(resolved, 'utf-8');
  const lines = raw.split('\n');
  let tagged = tagLines(lines);

  if (input.range) {
    const start = Math.max(1, input.range.start);
    const end = Math.min(tagged.length, input.range.end);
    tagged = tagged.slice(start - 1, end);
  }

  return {
    path: resolved,
    total_lines: lines.length,
    content: formatTaggedLines(tagged)
  };
}

export async function handleHashlineEdit(input: HashlineEditInput): Promise<object> {
  const resolved = resolvePath(input.path);

  if (!fs.existsSync(resolved)) {
    return { error: `File not found: ${resolved}` };
  }

  const raw = fs.readFileSync(resolved, 'utf-8');
  const lines = raw.split('\n');
  const tagged = tagLines(lines);

  // Resolve all references upfront before mutating anything.
  // This validates every hash in one pass.
  interface ResolvedOp {
    type: string;
    startIdx: number;     // 0-based index
    endIdx: number;       // 0-based index (inclusive)
    content?: string[];
  }

  const resolved_ops: ResolvedOp[] = [];

  for (const op of input.operations) {
    const startLine = resolveRef(op.target, tagged);
    const startIdx = startLine - 1;

    let endIdx = startIdx;
    if ('end_target' in op && op.end_target) {
      const endLine = resolveRef(op.end_target, tagged);
      endIdx = endLine - 1;
      if (endIdx < startIdx) {
        return { error: `Range end (${endLine}) is before start (${startLine})` };
      }
    }

    const contentLines = 'content' in op && op.content !== undefined
      ? op.content.split('\n')
      : undefined;

    resolved_ops.push({
      type: op.type,
      startIdx,
      endIdx,
      content: contentLines
    });
  }

  // Sort by startIdx descending so bottom-up application preserves indices.
  resolved_ops.sort((a, b) => b.startIdx - a.startIdx);

  // Check for overlapping ranges.
  for (let i = 0; i < resolved_ops.length - 1; i++) {
    const current = resolved_ops[i];
    const next = resolved_ops[i + 1];
    if (next.endIdx >= current.startIdx) {
      return {
        error: `Overlapping operations: lines ${next.startIdx + 1}-${next.endIdx + 1} and ${current.startIdx + 1}-${current.endIdx + 1}. Split into separate edit calls.`
      };
    }
  }

  // Apply edits bottom-to-top.
  const result = [...lines];

  for (const op of resolved_ops) {
    switch (op.type) {
      case 'replace': {
        const count = op.endIdx - op.startIdx + 1;
        result.splice(op.startIdx, count, ...(op.content ?? []));
        break;
      }
      case 'insert_after': {
        result.splice(op.endIdx + 1, 0, ...(op.content ?? []));
        break;
      }
      case 'insert_before': {
        result.splice(op.startIdx, 0, ...(op.content ?? []));
        break;
      }
      case 'delete': {
        const count = op.endIdx - op.startIdx + 1;
        result.splice(op.startIdx, count);
        break;
      }
    }
  }

  const newContent = result.join('\n');
  fs.writeFileSync(resolved, newContent, 'utf-8');

  // collect affected line ranges (0-based) from the edits
  const CONTEXT = 5;
  const affectedRanges: Array<{ start: number; end: number }> = [];

  for (const op of resolved_ops) {
    let editStart = op.startIdx;
    let editEnd = op.endIdx;

    // for inserts, the new content expands from the insertion point
    if (op.type === 'insert_after' || op.type === 'insert_before') {
      editEnd = editStart + (op.content?.length ?? 1) - 1;
    }
    // for replace, new content may be longer/shorter than original
    if (op.type === 'replace' && op.content) {
      editEnd = editStart + op.content.length - 1;
    }

    affectedRanges.push({
      start: Math.max(0, editStart - CONTEXT),
      end: Math.min(result.length - 1, editEnd + CONTEXT)
    });
  }

  // merge overlapping ranges
  affectedRanges.sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of affectedRanges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }

  // build context-only tagged output
  const newTagged = tagLines(result);
  const contextParts: string[] = [];
  for (const range of merged) {
    const slice = newTagged.slice(range.start, range.end + 1);
    contextParts.push(formatTaggedLines(slice));
  }

  return {
    success: true,
    path: resolved,
    operations_applied: input.operations.length,
    total_lines: result.length,
    content: contextParts.join('\n...\n')
  };
}

// --- Tool Definitions ---

export const toolDefinitions = [
  {
    name: 'hashline_read',
    description:
      'Read a file with hashline-tagged lines. Each line is returned as "lineNumber:hash|content" where hash is a ' +
      'short content fingerprint. Use these line:hash references in hashline_edit to make precise edits without ' +
      'reproducing existing content. Always read (or re-read) a file before editing to get current hashes.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        path: { type: 'string', description: 'Absolute or relative file path to read' },
        range: {
          type: 'object',
          properties: {
            start: { type: 'number', description: 'Start line (1-indexed, inclusive)' },
            end: { type: 'number', description: 'End line (1-indexed, inclusive)' }
          },
          required: ['start', 'end'],
          description: 'Optional line range. Omit to read entire file.'
        }
      },
      required: ['path']
    }
  },
  {
    name: 'hashline_edit',
    description:
      'Edit a file using hashline references from hashline_read. Reference lines by "line:hash" (e.g. "12:a3") — ' +
      'if the hash doesn\'t match the current file, the edit is rejected (re-read and retry). ' +
      'Supports: replace (single line or range), insert_after, insert_before, delete (single line or range). ' +
      'Multiple operations are applied bottom-to-top to preserve line numbers. ' +
      'Returns a context window around edited lines with updated hashes.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        path: { type: 'string', description: 'Absolute or relative file path to edit' },
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['replace', 'insert_after', 'insert_before', 'delete'],
                description: 'Operation type'
              },
              target: {
                type: 'string',
                description: 'Line reference "line:hash" (e.g. "12:a3")'
              },
              end_target: {
                type: 'string',
                description: 'End line reference for range ops (inclusive). Omit for single-line ops.'
              },
              content: {
                type: 'string',
                description: 'New content (may contain newlines). Required for replace/insert, omit for delete.'
              }
            },
            required: ['type', 'target']
          },
          description: 'Edit operations to apply.'
        }
      },
      required: ['path', 'operations']
    }
  }
];
