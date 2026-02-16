# hashline-mcp

an MCP server for precise, hash-referenced file editing. instead of reproducing exact content or relying on fragile line numbers, models reference lines by short content hashes — making edits atomic, verifiable, and resistant to state drift.

## the problem

current LLM edit tools are broken in predictable ways:

- **patch format** fails catastrophically on most models (50%+ failure rates outside fine-tuned environments)
- **string replacement** requires perfect reproduction of content including whitespace — the "string not found" error is practically a meme at this point
- **full file rewrites** work but waste tokens and fall apart on large files

all of these approaches force models to recall exact file content they've already seen, which is fundamentally the wrong abstraction.

## the idea

tag each line with a short content hash. models reference lines by `line:hash` instead of reproducing content:

```
12:a3|function hello() {
13:f1|  return "world";
14:0e|}
```

to edit line 13, a model just says "replace `13:f1` with `return "hello";`" — no need to perfectly recall the original string, no whitespace sensitivity, no ambiguity about which occurrence to match.

if the file changed since the model last read it, the hash won't match and the edit fails cleanly. re-read, retry. simple.

## tools

### `hashline_read`

reads a file and returns every line tagged as `lineNumber:hash|content`, where the hash is the first 2 hex characters of SHA-256 of the line content.

```json
{
  "path": "src/index.ts",
  "range": { "start": 1, "end": 50 }
}
```

### `hashline_edit`

applies one or more operations using `line:hash` references. all hashes are validated upfront — if any mismatch, the entire edit is rejected (atomic all-or-nothing). operations are applied bottom-to-top to preserve line numbers.

supported operations:

| operation | description |
|-----------|-------------|
| `replace` | replace a single line or range with new content |
| `insert_after` | insert content after a referenced line |
| `insert_before` | insert content before a referenced line |
| `delete` | delete a single line or range |

```json
{
  "path": "src/index.ts",
  "operations": [
    { "type": "replace", "target": "12:a3", "content": "function greet() {" },
    { "type": "delete", "target": "20:b7", "end_target": "25:c1" },
    { "type": "insert_after", "target": "30:d4", "content": "// new section\nconst x = 1;" }
  ]
}
```

after a successful edit, the response includes a context window (±5 lines around each edit) with updated hashes so the model can continue editing without a full re-read.

## setup

requires node 18+.

```bash
npm install
npm run build
```

### claude code integration

add to your MCP config (`~/.claude/settings.json` or project-level):

```json
{
  "mcpServers": {
    "hashline": {
      "command": "node",
      "args": ["path/to/hashline-mcp/dist/index.js"]
    }
  }
}
```

### development

```bash
npm run dev   # runs with tsx, no build step needed
```

## design decisions

- **2-char hashes**: short enough to not bloat context, long enough to catch stale state. collisions are theoretically possible but practically irrelevant — the goal is detecting file changes, not cryptographic uniqueness
- **bottom-to-top application**: when multiple operations target different lines, applying from the bottom up means earlier operations don't shift line numbers for later ones
- **overlap rejection**: overlapping ranges in a single edit call are rejected — forces explicit separation and prevents ambiguous intent
- **all-or-nothing validation**: one bad hash fails the entire edit. no partial mutations, no corrupted state

## tech stack

- TypeScript + Node.js
- `@modelcontextprotocol/sdk` for MCP server/transport
- `zod` for schema validation
- stdio transport (works with any MCP client)

## inspiration

the hashline concept was inspired by [Can Bölük](https://blog.can.ac)'s article [*The Harness Problem*](https://blog.can.ac/2026/02/12/the-harness-problem/), which argues that the tooling mediating between LLMs and code changes — not the models themselves — is the real bottleneck in AI-assisted development. the article demonstrates that line-hash referencing dramatically improves edit success rates across models while reducing token usage.

## license

MIT
