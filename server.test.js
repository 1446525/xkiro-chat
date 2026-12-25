'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMcpBody } = require('./server');

test('matches JSON-RPC responses by request id', () => {
  const response = { jsonrpc: '2.0', id: 3, result: { tools: [] } };
  assert.deepEqual(parseMcpBody(JSON.stringify(response), 'application/json', 3), response);
  assert.equal(parseMcpBody(JSON.stringify(response), 'application/json', 4), null);
});

test('finds the matching response in SSE and ignores unrelated events', () => {
  const body = [
    'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}',
    'event: message\ndata: {"jsonrpc":"2.0","id":"call-7","result":{"ok":true}}',
  ].join('\n\n');
  assert.deepEqual(parseMcpBody(body, 'text/event-stream', 'call-7'), {
    jsonrpc: '2.0', id: 'call-7', result: { ok: true },
  });
});

test('does not substitute an unrelated final SSE event for a missing response', () => {
  const body = 'data: {"jsonrpc":"2.0","id":99,"result":{}}';
  assert.equal(parseMcpBody(body, 'text/event-stream', 7), null);
  assert.equal(parseMcpBody(body, 'text/event-stream'), null);
});
