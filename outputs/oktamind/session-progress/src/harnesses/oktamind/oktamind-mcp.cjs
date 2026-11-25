'use strict';
// MCP stdio entry of the OKtaMind plugin. The ledger directory comes from PLUGIN_DATA, injected by OKtaMind.
const { serveMcp } = require('../../mcp-stdio.cjs');
const { buildToolCatalog, createProgressCaller } = require('./oktamind-adapter.cjs');

serveMcp({
  name: 'session-progress',
  tools: buildToolCatalog(),
  callTool: createProgressCaller({ dataDir: () => process.env.PLUGIN_DATA }),
});
