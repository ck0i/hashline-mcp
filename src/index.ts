import { startServer } from './server.js';

startServer().catch((err) => {
  console.error('Failed to start hashline-mcp:', err);
  process.exit(1);
});
