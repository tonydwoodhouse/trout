#!/usr/bin/env node
// trout-mcp: the agent interface, run locally by Claude Code over stdio and
// registered by the plugin's .mcp.json.
//
// stdout is the protocol channel, so everything human-readable goes to stderr.
//
// A missing or incomplete config does not stop the server starting: it starts,
// and every tool answers with what to do about it. Otherwise Claude Code shows a
// bare "connection closed" and the person has no idea why.
//
// Which project it is serving comes from its working directory, which Claude
// Code sets to the project it was opened in. That is how one plugin install can
// carry a board for each host repo.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadConfig, configSource } from '../../lib/config.mjs';
import { createServer } from './server.mjs';
import { Session } from './session.mjs';

const log = (msg) => process.stderr.write(`[trout-mcp] ${msg}\n`);

const source = configSource();
let config = null;
let configError = null;
try {
  config = await loadConfig();
  log(`project ${source.project}, config ${source.path}`);
} catch (err) {
  configError = err.message;
  log(`${err.message} (looked at ${source.path})`);
}

const session = new Session(config, { configError, log });
const server = createServer(session);
await server.connect(new StdioServerTransport());

const shutdown = async () => {
  await session.close().catch(() => {});
  process.exit(0);
};
process.stdin.on('close', shutdown);
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
