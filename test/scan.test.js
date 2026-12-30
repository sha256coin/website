// The balance scan (scantxoutset) through the RPC proxy: what is let through,
// one scan at a time, and no failed scan ever answered with HTTP 200 (wallets
// up to web 3.2.0 / Android 1.7.2 would show it as a balance of 0).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { checkScanParams, ScanQueue } = require('../app/scan');

const ADDRESS = 's21qmxrw6qdh5g3ztfcwm0et5l8mvws4eva20fdh95';
const entry = (address = ADDRESS) => ({ desc: `addr(${address})` });
const START = ['start', [entry()]];
const DONE = { success: true, txouts: 1, height: 1, unspents: [], total_amount: 0 };
const BUSY = { code: -8, message: 'Scan already in progress, use action "abort" or "status"' };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A fake node that, like the real one, refuses a scan while another runs.
const node = { calls: 0, active: 0, collisions: 0, ms: 30, next: [] };
let nodeServer;
let site;
let base;
let nextIp = 1;

test.before(async () => {
  nodeServer = http.createServer(async (req, res) => {
    let data = '';
    for await (const c of req) data += c;
    const body = JSON.parse(data);
    const send = (result, error = null) => {
      res.statusCode = error ? 500 : 200; // as the real node does
      res.end(JSON.stringify({ result, error, id: body.id }));
    };
    if (body.method !== 'scantxoutset') return send(7);
    node.calls++;
    const scripted = node.next.shift();
    if (scripted === 'hang') return;
    if (scripted === 'cut') return res.destroy();
    if (scripted) return send(scripted.result ?? null, scripted.error);
    if (node.active) {
      node.collisions++;
      return send(null, BUSY);
    }
    node.active++;
    await sleep(node.ms);
    node.active--;
    send(DONE);
  });
  await new Promise((resolve) => nodeServer.listen(0, '127.0.0.1', resolve));
  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}`;
  site = spawn(process.execPath, [path.join(__dirname, '..', 'app', 'server.js')], {
    env: {
      PATH: process.env.PATH, PORT: String(port), RPC_USER: 'u', RPC_PASSWORD: 'p', RPC_HOST: '127.0.0.1',
      RPC_PORT: String(nodeServer.address().port), RPC_TIMEOUT_MS: '1500', SCAN_WAIT_MS: '1000', SCAN_BUSY_MS: '700',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    site.stdout.on('data', (c) => String(c).includes('S256 Website running') && resolve());
    site.once('exit', (code) => reject(new Error(`server exited (${code})`)));
  });
});

test.after(() => {
  site.kill();
  nodeServer.closeAllConnections();
  nodeServer.close();
});

test.beforeEach(() => Object.assign(node, { calls: 0, collisions: 0, ms: 30, next: [] }));

// Every call comes from a new visitor unless an address is given.
function post(params, { ip = `198.51.100.${nextIp++}`, signal, method = 'scantxoutset' } = {}) {
  return fetch(`${base}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify({ jsonrpc: '1.0', id: 'web', method, params }),
    signal,
  });
}

test('a normal scan is passed on unchanged', async () => {
  const res = await post(START);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).result, DONE);
});

test('only "start" with plain addresses reaches the node', async () => {
  const bad = [
    ['abort'], ['status'], ['ABORT'], ['start'], [], ['start', []], ['start', {}], ['start', entry()],
    ['start', [entry()], 'extra'], ['abort', [entry()]], [['start'], [entry()]],
    ['start', [`addr(${ADDRESS})`]],
    ['start', [null]], ['start', [[entry()]]], ['start', [{}]], ['start', [{ desc: 5 }]],
    ['start', [{ ...entry(), range: 1000 }]], ['start', [{ ...entry(), range: [0, 1000000] }]],
    ['start', [{ desc: 'wpkh(xpub6BosfCnifzxcFwrSzQiqu2DBVTshkCXacvNsWGYJVVhhawA7d4R5WSWGFNbi8Aw6ZRc1brxMyWMzG3DSSSSoekkudhUd9yLb6qx39T9nMdj/0/*)' }]],
    ['start', [{ desc: 'raw(0014d986ed01b7a22225a70edbf2ba7cfb63a15cb3aa)' }]],
    ['start', [{ desc: `addr(${ADDRESS})#abcdefgh` }]], ['start', [{ desc: `addr(${ADDRESS})\n` }]],
    ['start', [{ desc: `combo(${ADDRESS})` }]], ['start', [{ desc: 'addr()' }]],
    ['start', [entry(), { desc: 'raw(00)' }]],
  ];
  for (const params of bad) assert.ok(checkScanParams(params, 500), JSON.stringify(params));
  for (const params of bad.slice(0, 6)) assert.equal((await post(params)).status, 400, JSON.stringify(params));
  assert.equal((await post(['abort'], { method: 'ScanTxOutSet' })).status, 400);
  assert.equal(node.calls, 0);
});

test('500 addresses fit in one scan, 501 do not', async () => {
  const list = (n) => ['start', Array.from({ length: n }, () => entry())];
  assert.equal((await post(list(500))).status, 200);
  const res = await post(list(501));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /maximum 500/);
  assert.equal(node.calls, 1);
});

test('20 scans at the same moment all succeed, one after the other', async () => {
  const all = await Promise.all(Array.from({ length: 20 }, () => post(START)));
  assert.deepEqual(all.map((r) => r.status), Array(20).fill(200));
  assert.equal(node.calls, 20);
  assert.equal(node.collisions, 0);
});

test('other calls do not wait for scans', async () => {
  node.ms = 500;
  const slow = post(START);
  await sleep(50);
  const t = Date.now();
  assert.equal((await post([], { method: 'getblockcount' })).status, 200);
  assert.ok(Date.now() - t < 300);
  await slow;
});

test('a scan started outside the proxy is waited for', async () => {
  node.next = [{ error: BUSY }, { error: BUSY }];
  assert.equal((await post(START)).status, 200);
  assert.equal(node.calls, 3);
});

test('no failed scan is answered with 200, and the queue goes on after each', async () => {
  const cases = [
    [Array(20).fill({ error: BUSY }), 503],
    [[{ result: { ...DONE, success: false } }], 503], // aborted
    [[{ result: null }], 503],
    [[{ result: { success: true } }], 503],
    [[{ error: { code: -5, message: 'Address is not valid' } }], 400],
    [[{ error: { code: -28, message: 'Loading block index' } }], 502],
    [['cut'], 500],
    [['hang'], 504],
  ];
  for (const [next, status] of cases) {
    node.next = [...next];
    assert.equal((await post(START)).status, status, JSON.stringify(next[0]));
    node.next = [];
    assert.equal((await post(START)).status, 200);
  }
});

test('one visitor can have 10 scans at once, others are not affected', async () => {
  const ip = '203.0.113.9';
  const mine = Array.from({ length: 12 }, () => post(START, { ip }));
  const other = post(START);
  const codes = (await Promise.all(mine)).map((r) => r.status).sort();
  assert.deepEqual(codes, [...Array(10).fill(200), 429, 429]);
  assert.equal((await other).status, 200);
  assert.equal((await post(START, { ip })).status, 200); // free again
});

test('waiting too long for a turn gives 503', async () => {
  node.ms = 1300;
  const first = post(START);
  await sleep(50);
  const second = await post(START);
  assert.equal(second.status, 503);
  assert.equal((await first).status, 200);
  assert.equal(node.calls, 1);
});

test('a visitor who leaves gives up the place in the queue', async () => {
  node.ms = 400;
  const first = post(START);
  await sleep(50);
  const leave = new AbortController();
  const gone = post(START, { signal: leave.signal }).catch((e) => e.name);
  const third = post(START);
  await sleep(50);
  leave.abort();
  assert.equal(await gone, 'AbortError');
  assert.equal((await first).status, 200);
  assert.equal((await third).status, 200);
  assert.equal(node.calls, 2);
});

test('queue: full, and a job that throws', async () => {
  const q = new ScanQueue({ maxWaiting: 2, maxPerClient: 9, waitMs: 1000 });
  const job = () => sleep(20).then(() => 'ok');
  const results = await Promise.all(['a', 'b', 'c', 'd'].map((c) => q.run(c, job)));
  assert.deepEqual(results, ['ok', 'ok', 'ok', { refused: 'full' }]);
  await assert.rejects(q.run('a', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await q.run('a', job), 'ok');
  assert.equal(q.perClient.size, 0);
  assert.equal(q.running, false);
});
