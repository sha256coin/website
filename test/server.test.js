// Starts app/server.js as its own process on a free loopback port, next to a
// fake S256 node (for /rpc) and a fake faucet service (for /faucet/*), and
// checks what visitors get. Every setting the server reads is passed in, so
// the real RPC login in a local .env is never used (dotenv does not override
// variables that are already set).
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
  });
}

const rpcCalls = [];
const faucetCalls = [];
let site;
let rpcNode;
let faucet;
let base;

test.before(async () => {
  rpcNode = await listen(async (req, res) => {
    const body = JSON.parse(await readBody(req));
    rpcCalls.push({ auth: req.headers.authorization, body });
    if (body.method === 'scantxoutset') return; // a node that never answers
    if (body.method === 'getrawmempool') return res.end('"' + 'x'.repeat(11 * 1024 * 1024) + '"'); // over 10 MB
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ result: 1234, error: null, id: body.id }));
  });
  faucet = await listen(async (req, res) => {
    faucetCalls.push({ method: req.method, url: req.url, xff: req.headers['x-forwarded-for'], body: await readBody(req) });
    res.statusCode = req.url === '/faucet/claim' ? 429 : 200;
    res.end(JSON.stringify({ ok: req.url !== '/faucet/claim', from: 'fake-faucet' }));
  });

  const port = await new Promise((resolve) => {
    const probe = http.createServer().listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
  base = `http://127.0.0.1:${port}`;

  site = spawn(process.execPath, [path.join(__dirname, '..', 'app', 'server.js')], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      RPC_USER: 'test-user',
      RPC_PASSWORD: 'test-pass',
      RPC_HOST: '127.0.0.1',
      RPC_PORT: String(rpcNode.address().port),
      RPC_TIMEOUT_MS: '500',
      FAUCET_URL: `http://127.0.0.1:${faucet.address().port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    let out = '';
    const onData = (chunk) => {
      out += chunk;
      if (out.includes('S256 Website running')) resolve();
    };
    site.stdout.on('data', onData);
    site.stderr.on('data', (chunk) => (out += chunk));
    site.once('exit', (code) => reject(new Error(`server exited (${code}):\n${out}`)));
    setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 10000);
  });
});

test.after(() => {
  site.kill();
  rpcNode.closeAllConnections();
  rpcNode.close();
  faucet.close();
});

function get(p, headers = {}) {
  return fetch(base + p, { headers, redirect: 'manual' });
}

function rpc(body, headers = {}) {
  return fetch(`${base}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

test('pages open with and without .html', async () => {
  for (const p of ['/', '/faucet', '/faucet.html', '/timestamp', '/timestamp.html', '/mining', '/privacy', '/terms', '/risk-disclosure',
    '/media_kit', '/media_kit.html', '/markets', '/partners', '/whitepaper.html']) {
    const res = await get(p);
    assert.equal(res.status, 200, p);
    assert.match(res.headers.get('content-type'), /^text\/html/, p);
  }
});

test('a trailing slash redirects to the page without it, keeping the query', async () => {
  for (const [from, to] of [
    ['/faucet/', '/faucet'],
    ['/media_kit/', '/media_kit'],
    ['/mining/?ref=x', '/mining?ref=x'],
    ['/nope/', '/nope'],
  ]) {
    const res = await get(from);
    assert.equal(res.status, 301, from);
    assert.equal(res.headers.get('location'), to, from);
  }
});

test('the slash redirect never leaves the site', async () => {
  for (const p of ['//evil.example/', '///evil.example//']) {
    const res = await fetch(base + p, { redirect: 'manual' });
    assert.equal(res.status, 301, p);
    assert.equal(res.headers.get('location'), '/evil.example', p);
  }
  const raw = await new Promise((resolve) => {
    http.get(`${base}/\\evil.example/`, (res) => { res.resume(); resolve(res); });
  });
  assert.equal(raw.headers.location, '/evil.example');
});

test('folders and unknown paths are 404, POST is never redirected', async () => {
  assert.equal((await get('/css')).status, 404);
  assert.equal((await get('/nope')).status, 404);
  assert.equal((await fetch(`${base}/faucet/`, { method: 'POST', redirect: 'manual' })).status, 404);
});

test('server files and hidden files cannot be fetched', async () => {
  for (const p of ['/.env', '/.git/config', '/package.json', '/package-lock.json', '/server.js', '/app/server.js',
    '/README.md', '/.env/']) {
    const res = await get(p);
    assert.ok([403, 404].includes(res.status), `${p} gave ${res.status}`);
  }
});

test('assets, legacy asset URLs and crawler files are served with the right caching', async () => {
  const css = await get('/css/styles.css');
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /^text\/css/);
  assert.match(css.headers.get('cache-control'), /max-age=86400/);

  assert.equal((await get('/faucet')).headers.get('cache-control'), 'no-cache');
  assert.equal((await get('/faucet.html')).headers.get('cache-control'), 'no-cache');

  for (const p of ['/styles.css', '/script.js', '/s256_logo.png', '/robots.txt', '/sitemap.xml', '/llms.txt']) {
    assert.equal((await get(p)).status, 200, p);
  }
});

test('security headers are set', async () => {
  const res = await get('/');
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self' https:\/\/challenges\.cloudflare\.com/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains; preload');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.match(res.headers.get('permissions-policy'), /camera=\(\)/);
  assert.match(res.headers.get('ratelimit-limit'), /^1200/);
});

test('cross-origin requests: the site itself is allowed, other sites are refused', async () => {
  const own = await get('/faucet', { origin: 'https://sha256coin.eu' });
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('access-control-allow-origin'), 'https://sha256coin.eu');

  const other = await get('/faucet', { origin: 'https://evil.example' });
  assert.equal(other.status, 500);
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('rpc: allowed calls reach the node with its login, others are refused', async () => {
  rpcCalls.length = 0;
  let res = await rpc({ method: 'getblockcount' }, { origin: 'https://sha256coin.eu' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result, 1234);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://sha256coin.eu');
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].auth, `Basic ${Buffer.from('test-user:test-pass').toString('base64')}`);
  assert.deepEqual(rpcCalls[0].body.params, []);
  assert.equal(rpcCalls[0].body.method, 'getblockcount');

  assert.equal((await rpc({ method: 'dumpprivkey', params: ['x'] })).status, 403);
  // wallet RPC, used by neither wallet: removed from the allowlist 2026-12-20
  assert.equal((await rpc({ method: 'getaddressinfo', params: ['S000000000000000000000000000000000'] })).status, 403);
  assert.equal((await rpc({ method: 'getblockhash', params: [-1] })).status, 400);
  assert.equal((await rpc({ method: 'getblock', params: ['not-a-hash'] })).status, 400);
  assert.equal((await rpc({ params: [] })).status, 400);
  assert.equal((await rpc('')).status, 400);
  assert.equal((await rpc('{not json')).status, 400);
  assert.equal((await rpc({ method: 'getblockcount', pad: 'x'.repeat(60 * 1024) })).status, 413);
  assert.equal(rpcCalls.length, 1);

  const preflight = await fetch(`${base}/rpc`, {
    method: 'OPTIONS',
    headers: { origin: 'https://sha256coin.eu', 'access-control-request-method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://sha256coin.eu');
});

test('faucet: status and claim are passed on with the visitor address set by us', async () => {
  faucetCalls.length = 0;
  let res = await get('/faucet/status', { 'x-forwarded-for': '203.0.113.7' });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, from: 'fake-faucet' });
  assert.equal(res.headers.get('cache-control'), 'no-store');

  res = await fetch(`${base}/faucet/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9, 203.0.113.8' },
    body: JSON.stringify({ address: 's21qx', turnstileToken: 'tok', extra: 'dropped' }),
  });
  assert.equal(res.status, 429); // the fake faucet's answer is passed through as is
  assert.deepEqual(faucetCalls.map((c) => [c.method, c.url, c.xff]), [
    ['GET', '/faucet/status', '203.0.113.7'],
    ['POST', '/faucet/claim', '203.0.113.8'], // nginx's entry, not the one the visitor sent
  ]);
  assert.deepEqual(JSON.parse(faucetCalls[1].body), { address: 's21qx', turnstileToken: 'tok' });
});

test('stamps: status, lookup and create reach the faucet service with only the fields it needs', async () => {
  faucetCalls.length = 0;
  const hash = 'AB'.repeat(32);
  let res = await get('/stamp/status', { 'x-forwarded-for': '203.0.113.20' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');

  res = await get(`/stamp/lookup/${hash}`, { 'x-forwarded-for': '203.0.113.21' });
  assert.equal(res.status, 200);
  // refused before anything reaches the faucet (the dotted path already by the hidden-file guard)
  for (const bad of ['abc', 'z'.repeat(64), `${hash}00`, '..%2F..%2Ffaucet%2Fstatus']) {
    res = await get(`/stamp/lookup/${bad}`);
    assert.ok([400, 403].includes(res.status), `${bad}: ${res.status}`);
  }

  res = await fetch(`${base}/stamp/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.9, 203.0.113.22' },
    body: JSON.stringify({ hash, turnstileToken: 'tok', ip: '1.2.3.4' }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(faucetCalls.map((c) => [c.method, c.url, c.xff]), [
    ['GET', '/stamp/status', '203.0.113.20'],
    ['GET', `/stamp/lookup/${hash.toLowerCase()}`, '203.0.113.21'],
    ['POST', '/stamp/create', '203.0.113.22'],
  ]);
  assert.deepEqual(JSON.parse(faucetCalls[2].body), { hash, turnstileToken: 'tok' });
});

test('stamps: at most 10 creates a minute per visitor', async () => {
  const create = (ip) => fetch(`${base}/stamp/create`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: '{}',
  });
  for (let i = 0; i < 10; i++) assert.equal((await create('203.0.113.60')).status, 200);
  const res = await create('203.0.113.60');
  assert.equal(res.status, 429);
  assert.equal((await res.json()).reason, 'rate_limited');
  assert.equal((await create('203.0.113.61')).status, 200);
});

test('faucet: at most 10 claims a minute per visitor', async () => {
  const claim = (ip) => fetch(`${base}/faucet/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: '{}',
  });
  for (let i = 0; i < 10; i++) assert.equal((await claim('203.0.113.50')).status, 429);
  faucetCalls.length = 0;
  const limited = await claim('203.0.113.50');
  assert.equal(limited.status, 429);
  assert.equal((await limited.json()).reason, 'rate_limited');
  assert.equal(faucetCalls.length, 0);
  await claim('203.0.113.51');
  assert.equal(faucetCalls.length, 1);
});

test('rpc: a node that times out or answers too much gets one error reply, and the site stays up', async () => {
  let exited = false;
  site.once('exit', () => (exited = true));

  let res = await rpc({ method: 'scantxoutset', params: ['start', [{ desc: 'addr(s21qmxrw6qdh5g3ztfcwm0et5l8mvws4eva20fdh95)' }]] });
  assert.equal(res.status, 504);
  assert.deepEqual(await res.json(), { error: 'RPC timeout' });

  res = await rpc({ method: 'getrawmempool' });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'Response too large' });

  await new Promise((resolve) => setTimeout(resolve, 300)); // let any late error event fire
  assert.equal(exited, false, 'the website process crashed');
  assert.equal((await get('/')).status, 200);
});
