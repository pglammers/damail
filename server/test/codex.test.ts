import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, PASSWORD, setup, type Env } from './helpers.js';

let env: Env;
let web: Browser;
const bin = mkdtempSync(path.join(tmpdir(), 'damail-cli-'));
const originalPath = process.env.PATH;
const channel = { id: 'cli', name: 'Codex CLI', provider: 'codex', models: ['m'], concurrency: 1 };
const settings = { enabled: true, channelId: channel.id, model: 'm', channels: [channel], effort: 'low', openaiEffort: 'low' };
const call = (url: string, body: unknown, method = 'POST') =>
  web.request('/api/' + url, { method, headers: { 'content-type': 'application/json', 'x-damail': '1' }, body: JSON.stringify(body) });

// 在 PATH 放一个只讲 stdio 协议的假 CLI。测试不读本机登录态，也不需要联网。
function mockCli(mode = 'ok') {
  writeFileSync(path.join(bin, 'codex'), `#!/usr/bin/env node
const assert = require('node:assert/strict');
const mode = ${JSON.stringify(mode)};
assert.deepEqual(process.argv.slice(2), ['app-server', '--stdio', '--forced-login-method', 'chatgpt']);
for (const k of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'MASTER_KEY', 'DATABASE_URL']) assert.equal(process.env[k], undefined);
assert.equal(process.env.HOME, process.env.CODEX_HOME);
const send = (msg) => console.log(JSON.stringify(msg));
const threadId = 'thread';
const event = (method, params) => send({ method, params: { threadId, ...params } });
function finish(text) {
  event('item/agentMessage/delta', { delta: text });
  event('item/completed', { item: { type: 'agentMessage', text } });
  event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 42, cachedInputTokens: 10, outputTokens: 5 } } });
  event('turn/completed', { turn: { status: 'completed' } });
}
let tools = [];
const budget = mode === 'default-budget' ? [100, 80] : mode === 'custom-budget' ? [3, 2] : null;
function lookup(n) {
  send({ id: 100 + n, method: 'item/tool/call', params: { threadId, callId: 't' + n, tool: 'list_accounts', arguments: {} } });
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === 'initialize') reply({});
  if (method === 'account/read') reply({ account: { type: mode === 'key' ? 'apiKey' : 'chatgpt' } });
  if (method === 'model/list') reply({ data: [{ model: 'm' }], nextCursor: null });
  if (method === 'thread/start') {
    assert.equal(params.ephemeral, true);
    assert.equal(params.isolatedDynamicTools, true);
    assert.deepEqual(params.environments, []);
    tools = params.dynamicTools.map(t => t.name);
    reply({ thread: { id: threadId }, model: 'm', modelProvider: 'openai', isolatedDynamicTools: mode !== 'unsafe' });
  }
  if (method === 'turn/start') {
    reply({});
    if (budget && tools.length) return lookup(1);
    if (mode === 'hang') return;
    if (mode === 'broken') return console.log('invalid protocol: secret');
    if (mode === 'forbidden' || tools.length) {
      assert(!tools.includes('shell'));
      return send({ id: 8, method: 'item/tool/call', params: { threadId, callId: 't', tool: mode === 'forbidden' ? 'shell' : 'list_accounts', arguments: {} } });
    }
    assert.equal(params.effort, 'low');
    finish(JSON.stringify({ category: 'finance', priority: 'normal', summary: 'Test bill' }));
  }
  if (budget && id > 100 && result) {
    const n = id - 100;
    const [limit, warnAt] = budget;
    assert.equal(result.success, n <= limit);
    const [data, notice] = result.contentItems;
    if (n > limit) {
      assert.match(data.text, /Answer now/);
      return finish('Answered from earlier results');
    }
    assert.match(data.text, /work@local.test/);
    if (n === warnAt) assert.match(notice.text, /Wrap up/);
    else if (n === limit) assert.match(notice.text, /Answer now/);
    else assert.equal(notice, undefined);
    return lookup(n + 1);
  }
  if (id === 8 && result) {
    assert.equal(result.success, true);
    assert.match(result.contentItems[0].text, /work@local.test/);
    finish('Accounts found');
  }
});
`, { mode: 0o700 });
}

before(async () => {
  env = await setup({ PATH: bin + path.delimiter + originalPath, OPENAI_API_KEY: 'test', CODEX_API_KEY: 'test' });
  web = new Browser(env.base);
  assert.equal((await call('auth/login', { username: 'alice', password: PASSWORD })).status, 200);
});

after(async () => {
  process.env.PATH = originalPath;
  rmSync(bin, { recursive: true, force: true });
  await env?.close();
});

test('CLI 渠道不用 API Key，切换时不保留旧密钥、请求头和价格', async () => {
  const old = { ...channel, provider: 'openai', apiKey: 'secret', baseUrl: 'https://example.org', headers: { Authorization: 'secret' } };
  assert.equal((await call('admin/ai', { ...settings, channels: [old] }, 'PUT')).status, 200);
  assert.equal((await call('admin/ai', { ...settings, channels: [{ ...channel, prices: { m: { input: 1, output: 1 } } }] }, 'PUT')).status, 200);
  const { getAiConfig } = await import('../src/services/ai.js');
  const { channelUsable } = await import('../src/lib/ai-channel.js');
  const cfg = await getAiConfig();
  assert.ok(channelUsable(cfg));
  assert.equal(cfg.apiKey, null);
  assert.equal(cfg.baseUrl, null);
  assert.deepEqual(cfg.headers, {});
  assert.equal(cfg.price, null);
});

test('同步模型和测试邮件经过 CLI，记录用量', async () => {
  mockCli();
  const models = await call('admin/ai/models/sync', { channel });
  assert.deepEqual(((await models.json()) as { models: string[] }).models, ['m']);
  const res = await call('admin/ai/test', { channel, model: 'm', effort: 'low' });
  const result = (await res.json()) as { ok: boolean; insight: { summary: string } };
  assert.ok(result.ok);
  assert.equal(result.insight.summary, 'Test bill');
  const { listAiRequests } = await import('../src/services/ai-usage.js');
  const { items } = await listAiRequests({ purpose: 'test' }, 1, 1);
  assert.equal(items[0].inputTokens, 42);
  assert.equal(items[0].cacheReadTokens, 10);
  assert.equal(items[0].outputTokens, 5);
});

test('助手只调用 DaMail 工具，流式返回文字和用量', async () => {
  mockCli();
  assert.equal((await call('admin/ai', settings, 'PUT')).status, 200);
  const res = await call('admin/assistant/chat', { content: 'List accounts' });
  const body = await res.text();
  assert.match(body, /"type":"tool_done","id":"t","ok":true/);
  assert.match(body, /"type":"text","delta":"Accounts found"/);
  assert.match(body, /"type":"usage".*"outputTokens":5/);
});

async function checkBudget(limit: number, warnAt: number) {
  const res = await call('admin/assistant/chat', { content: 'List accounts', channelId: channel.id, model: 'm' });
  const body = await res.text();
  assert.doesNotMatch(body, /"type":"error"/);
  assert.equal(body.match(/"type":"tool_done"/g)?.length, limit);
  assert.equal(body.match(/"type":"tool_budget"/g)?.length, 2);
  for (const used of [warnAt, limit]) assert.ok(body.includes(JSON.stringify({ type: 'tool_budget', used, limit })));
  assert.match(body, /"type":"text","delta":"Answered from earlier results"/);
  assert.match(body, /"type":"done"/);
}

test('Codex 默认第 80 次提醒，第 100 次后不再执行工具，仍能回答', async () => {
  mockCli('default-budget');
  assert.equal((await call('admin/ai', settings, 'PUT')).status, 200);
  await checkBudget(100, 80);
});

test('自定义调用上限和提醒次数，旧客户端保存时保留设置，每次回答重新计数', async () => {
  mockCli('custom-budget');
  const save = (limit: number, warnAt: number) => call('admin/ai', { ...settings, codexTools: { limit, warnAt } }, 'PUT');
  for (const [limit, warnAt] of [[1, 1], [3, 0], [3, 3], [3, 4], [3, 1.5], [501, 80]]) {
    assert.equal((await save(limit, warnAt)).status, 400);
  }
  assert.equal((await save(3, 2)).status, 200);
  const saved = await call('admin/ai', settings, 'PUT');
  assert.deepEqual(((await saved.json()) as { codexTools: unknown }).codexTools, { limit: 3, warnAt: 2 });
  await checkBudget(3, 2);
  await checkBudget(3, 2);
});

test('拒绝 API Key 登录、未隔离的 CLI、越权工具和损坏的响应，不暴露原文', async () => {
  for (const mode of ['key', 'unsafe', 'forbidden', 'broken']) {
    mockCli(mode);
    const res = await call('admin/ai/test', { channel, model: 'm', effort: 'low' });
    const result = (await res.json()) as { ok: boolean; error: string };
    assert.equal(result.ok, false, mode);
    assert.match(result.error, /Codex CLI/);
    assert.doesNotMatch(result.error, /secret/);
  }
});

test('中止时不再等待 CLI', async () => {
  mockCli('hang');
  const { getAiConfig } = await import('../src/services/ai.js');
  const { codexText } = await import('../src/services/codex.js');
  const ac = new AbortController();
  const task = codexText(await getAiConfig(), 'test', 'hello', {}, {
    signal: ac.signal,
    history: [],
    tools: [],
    call: async () => assert.fail('unexpected tool'),
    text: () => assert.fail('unexpected text'),
  });
  const timer = setTimeout(() => ac.abort(), 250);
  try {
    await assert.rejects(task, { name: 'AbortError' });
  } finally {
    clearTimeout(timer);
  }
});
