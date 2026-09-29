// trout-mcp without a database: the tool surface, and what a person sees when
// the plugin has not been configured yet.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createServer } from '../mcp/src/server.mjs';
import { Session } from '../mcp/src/session.mjs';

async function connected(session) {
  const server = createServer(session);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test('the tool surface is the six task tools, the triage feed, grooming and the release tools', async () => {
  const client = await connected(new Session(null, { configError: 'not configured' }));
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      'board_summary', 'comment', 'create_release', 'create_task', 'get_task', 'link_tasks',
      'list_changes', 'list_releases', 'list_tasks', 'move_task', 'set_release_environment',
      'update_task',
    ]
  );

  // A link is one row read from both ends, so the tool takes the pair and the
  // type and nothing else. Naming the inverse swaps the pair rather than
  // writing a second row.
  const link = tools.find((t) => t.name === 'link_tasks');
  assert.deepEqual(link.inputSchema.required, ['from', 'to', 'link_type']);
  assert.deepEqual(
    link.inputSchema.properties.link_type.enum.slice().sort(),
    ['blocked_by', 'blocks', 'duplicate_of', 'duplicated_by', 'duplicates', 'related_to', 'relates_to']
  );

  // Grooming asks one question and gets the whole board back; nothing is required.
  const summary = tools.find((t) => t.name === 'board_summary');
  assert.ok(!summary.inputSchema.required?.length);
  const create = tools.find((t) => t.name === 'create_task');
  assert.deepEqual(create.inputSchema.required, ['title']);
  assert.ok(!create.inputSchema.properties.status.enum.includes('done'), 'the agent cannot create done work');

  // Nothing about the feed is required: with no arguments at all it answers
  // "what happened while I was away", which is the question triage asks.
  const changes = tools.find((t) => t.name === 'list_changes');
  assert.ok(!changes.inputSchema.required?.length);
  assert.deepEqual(changes.inputSchema.properties.actor.enum, ['human', 'agent', 'system', 'any']);

  // A release needs a label and nothing else: the tasks in it may arrive as keys
  // or as the commit range they were read out of.
  const release = tools.find((t) => t.name === 'create_release');
  assert.deepEqual(release.inputSchema.required, ['label']);
  assert.ok(release.inputSchema.properties.commits, 'a release can be opened from a commit range');

  // The pipeline is this project's, so the tool says which order it will rank in.
  const env = tools.find((t) => t.name === 'set_release_environment');
  assert.deepEqual(env.inputSchema.required, ['release', 'environment']);
  assert.match(env.description, /staging -> .*production/);
  await client.close();
});

test('without a config every tool says to run /trout:init instead of failing obscurely', async () => {
  const client = await connected(new Session(null, {
    configError: 'No trout config at x. Run /trout:init in the host app\'s repository first.',
  }));
  const res = await client.callTool({ name: 'list_tasks', arguments: {} });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /\/trout:init/);
  await client.close();
});

test('the server tells the agent the rules it is held to', async () => {
  const client = await connected(new Session(null, { configError: 'x' }));
  const instructions = client.getInstructions();
  assert.match(instructions, /commit message/);
  assert.match(instructions, /of your own accord/);
  assert.match(instructions, /explicitly told you/);
  await client.close();
});
