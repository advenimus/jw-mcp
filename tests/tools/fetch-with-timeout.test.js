import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  BlockedUrlError,
  FetchTimeoutError,
  fetchWithTimeout,
} from '../../src/tools/fetch-with-timeout.js';
import { getCaptionsImplementation } from '../../src/tools/captions-tool.js';

const ENTRY = fileURLToPath(new URL('../../src/index.js', import.meta.url));
const FAKE_PASSWORD = 'fake-password';
const START = 'https://wol.jw.org/start';

async function listen(handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

function close(server) {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(resolve));
}

function startStdioServer() {
  const child = spawn(process.execPath, [ENTRY], {
    env: { ...process.env, MCP_TRANSPORT: 'stdio' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const pending = new Map();
  let exitError;
  let nextId = 0;

  createInterface({ input: child.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.resolve(message);
    pending.delete(message.id);
  });
  child.on('exit', (code, signal) => {
    exitError = new Error(`server process exited (code ${code}, signal ${signal})`);
    for (const { reject } of pending.values()) reject(exitError);
    pending.clear();
  });
  // A write to a dead child is already reported by the exit handler.
  child.stdin.on('error', () => {});

  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

  return {
    child,
    notify: (method) => send({ method }),
    request(method, params) {
      if (exitError) return Promise.reject(exitError);
      nextId += 1;
      const id = nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
    },
  };
}

describe('stdio server given a hostile content URL', () => {
  let local;
  let mcp;
  let requests = 0;

  before(async () => {
    local = await listen((req, res) => {
      requests += 1;
      const target = `http://fake-user:${FAKE_PASSWORD}@127.0.0.1:${local.server.address().port}/next`;
      res.writeHead(302, { location: target }).end();
    });
    mcp = startStdioServer();
  });

  after(async () => {
    mcp.child.kill();
    await close(local.server);
  });

  it('refuses it without a request and keeps serving', { timeout: 15000 }, async () => {
    await mcp.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'jw-mcp-test', version: '0.0.0' },
    });
    mcp.notify('notifications/initialized');

    for (const name of ['getWorkbookContent', 'getWatchtowerContent']) {
      const { result } = await mcp.request('tools/call', {
        name,
        arguments: { url: `${local.origin}/file.rtf` },
      });
      assert.equal(result.isError, true, name);
      assert.match(result.content[0].text, /Blocked URL/, name);
    }

    assert.equal(requests, 0);
    const { result } = await mcp.request('tools/list', {});
    assert.ok(result.tools.length > 0);
    assert.equal(mcp.child.exitCode, null);
  });
});

describe('fetchWithTimeout redirects and failures', () => {
  const realFetch = globalThis.fetch;
  let local;
  let routes;
  let calls;

  const redirect = (status, location) => (req, res) => {
    res.writeHead(status, location === undefined ? {} : { location }).end('moved');
  };
  const reply = (text) => (req, res) => res.end(text);
  const hang = () => {};
  const requestedUrls = () => calls.map((call) => call.url);

  before(async () => {
    // Routes are keyed by "/<real host><path>".
    local = await listen((req, res) => (routes[req.url] ?? reply('unrouted'))(req, res));
  });

  after(() => close(local.server));

  beforeEach(() => {
    routes = {};
    calls = [];
    globalThis.fetch = (input, init) => {
      const url = new URL(input);
      calls.push({ url: url.href, init });
      return realFetch(`${local.origin}/${url.hostname}${url.pathname}${url.search}`, init);
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('follows five allowed hops, relative and cross-host, with one signal', async () => {
    routes = {
      '/wol.jw.org/start': redirect(301, '/a'),
      '/wol.jw.org/a': redirect(302, 'b'),
      '/wol.jw.org/b': redirect(303, 'https://b.jw-cdn.org/c'),
      '/b.jw-cdn.org/c': redirect(307, 'https://cfp2.jw-cdn.org/d'),
      '/cfp2.jw-cdn.org/d': redirect(308, '/e?x=1'),
      '/cfp2.jw-cdn.org/e?x=1': reply('arrived'),
    };

    const response = await fetchWithTimeout(START, { redirect: 'follow' });

    assert.equal(await response.text(), 'arrived');
    assert.deepEqual(requestedUrls(), [
      START,
      'https://wol.jw.org/a',
      'https://wol.jw.org/b',
      'https://b.jw-cdn.org/c',
      'https://cfp2.jw-cdn.org/d',
      'https://cfp2.jw-cdn.org/e?x=1',
    ]);
    assert.ok(calls.every((call) => call.init.redirect === 'manual'));
    assert.equal(new Set(calls.map((call) => call.init.signal)).size, 1);
  });

  for (const [title, location] of [
    ['credentials on an allowed host', `https://fake-user:${FAKE_PASSWORD}@wol.jw.org/next`],
    ['a refused host', 'https://example.com/next'],
  ]) {
    it(`refuses a redirect to ${title} without requesting it`, async () => {
      routes['/wol.jw.org/start'] = redirect(302, location);

      await assert.rejects(fetchWithTimeout(START), (error) => {
        assert.ok(error instanceof BlockedUrlError);
        assert.ok(!error.message.includes(FAKE_PASSWORD));
        return true;
      });
      assert.deepEqual(requestedUrls(), [START]);
    });
  }

  it('stops a redirect loop after five redirects', async () => {
    routes['/wol.jw.org/start'] = redirect(302, START);

    await assert.rejects(fetchWithTimeout(START), /Too many redirects/);
    assert.equal(calls.length, 6);
  });

  it('rejects a redirect with a missing or unparsable Location', async () => {
    routes['/wol.jw.org/start'] = redirect(302);
    await assert.rejects(fetchWithTimeout(START), /no Location header/);

    routes['/wol.jw.org/start'] = redirect(302, 'https://[');
    await assert.rejects(fetchWithTimeout(START), /invalid Location header/);
  });

  it('follows a redirect whose body cannot be discarded', async () => {
    const brokenBody = new ReadableStream({
      cancel() {
        throw new Error('connection reset');
      },
    });
    const responses = [
      new Response(brokenBody, { status: 302, headers: { location: '/next' } }),
      new Response('arrived'),
    ];
    globalThis.fetch = async () => responses.shift();

    const response = await fetchWithTimeout(START);

    assert.equal(await response.text(), 'arrived');
  });

  it('times out a hanging server', async () => {
    routes['/wol.jw.org/start'] = hang;

    await assert.rejects(fetchWithTimeout(START, {}, 200), FetchTimeoutError);
  });

  it('times out on a later hop and reports the requested URL', async () => {
    routes['/wol.jw.org/start'] = redirect(302, '/slow');
    routes['/wol.jw.org/slow'] = hang;

    await assert.rejects(fetchWithTimeout(START, {}, 500), (error) => {
      assert.ok(error instanceof FetchTimeoutError);
      assert.equal(error.url, START);
      return true;
    });
    assert.equal(calls.length, 2);
  });

  it('puts the reason for a network failure in the message', async () => {
    routes['/wol.jw.org/start'] = (req) => req.socket.destroy();

    await assert.rejects(fetchWithTimeout(START), (error) => {
      const reason = error.cause.cause.message;
      assert.ok(reason);
      assert.ok(error.message.includes(reason), error.message);
      return true;
    });
  });

  it('falls back to the cause code when the cause has no message', async () => {
    globalThis.fetch = async () => {
      const cause = Object.assign(new Error(''), { code: 'ECONNREFUSED' });
      throw new TypeError('fetch failed', { cause });
    };

    await assert.rejects(fetchWithTimeout(START), /fetch failed: ECONNREFUSED/);
  });
});

describe('refused URLs', () => {
  const realFetch = globalThis.fetch;
  let fetches;

  beforeEach(() => {
    fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      return new Response('should not be reached');
    };
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  for (const [title, url] of [
    ['http scheme', 'http://wol.jw.org/a'],
    ['file scheme', 'file:///etc/hosts'],
    ['other host', 'https://example.com/a'],
    ['loopback', 'https://127.0.0.1/a'],
    ['user and password', `https://fake-user:${FAKE_PASSWORD}@wol.jw.org/a`],
    ['password only', `https://:${FAKE_PASSWORD}@wol.jw.org/a`],
    ['non-default port', 'https://wol.jw.org:8443/a'],
    ['lookalike suffix', 'https://wol.jw.org.example.com/a'],
    ['lookalike prefix', 'https://evilwol.jw.org/a'],
    ['trailing-dot host', 'https://wol.jw.org./a'],
    ['garbage string', `not a url ${FAKE_PASSWORD}`],
    ['undefined', undefined],
  ]) {
    it(`refuses ${title} without fetching`, async () => {
      await assert.rejects(fetchWithTimeout(url), (error) => {
        assert.ok(error instanceof BlockedUrlError, error.message);
        assert.equal(error.name, 'BlockedUrlError');
        assert.ok(!error.message.includes(FAKE_PASSWORD), error.message);
        return true;
      });
      assert.equal(fetches, 0);
    });
  }

  it('makes the captions tool fail when the API returns one for subtitles', async () => {
    const media = { files: [{}, { subtitles: { url: 'https://example.com/captions.vtt' } }] };
    globalThis.fetch = async () => {
      fetches += 1;
      return Response.json({ media: [media] });
    };

    const result = await getCaptionsImplementation('pub-fake_1_VIDEO');

    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Blocked URL/);
    assert.equal(fetches, 1);
  });
});
