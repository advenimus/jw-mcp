import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { createServer } from 'node:net';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { CIMD_FETCH_TIMEOUT_MS, CIMD_MAX_BYTES } from '../../src/auth/constants.js';
import { completeOAuthHandshake } from '../handshake.js';
import { pendingIdFromLoginHtml } from '../helpers.js';

const SECRET = 'test-secret-value';
const CLIENT_ORIGIN = 'https://client.test';
const ENTRY = fileURLToPath(new URL('../../src/index.js', import.meta.url));
const STUB = new URL('../cimd-network-stub.js', import.meta.url).href;
const REQUEST_DEADLINE_MS = CIMD_FETCH_TIMEOUT_MS * 2 + 2000;
const PKCE_CHALLENGE = 'A'.repeat(43);

function redirectTo(location) {
  return (_req, res) => {
    res.writeHead(302, { location });
    res.end();
  };
}

function neverEnding(status, headers = {}) {
  return (_req, res) => {
    res.writeHead(status, headers);
    res.write('x');
  };
}

const documents = {
  '/redirect-private': redirectTo('https://private.test/client.json'),
  '/redirect-credentials': redirectTo('https://user:pass@client.test/client.json'),
  '/redirect-unfinished': neverEnding(302, { location: 'https://private.test/client.json' }),
  '/redirect-to-stalled': neverEnding(302, { location: '/stalled-headers' }),
  '/redirect-to-valid': neverEnding(302, { location: '/valid-target' }),
  '/not-json': (_req, res) => res.end('<html></html>'),
  '/oversized': (_req, res) => res.write(Buffer.alloc(CIMD_MAX_BYTES + 1)),
  '/oversized-declared': neverEnding(200, { 'content-length': CIMD_MAX_BYTES + 1 }),
  '/bad-status': (_req, res) => {
    res.statusCode = 500;
    res.end('error');
  },
  '/bad-status-unfinished': neverEnding(500),
  '/stalled-headers': () => {},
  '/stalled-body': neverEnding(200),
};

function clientDocument(path) {
  return JSON.stringify({
    client_id: `${CLIENT_ORIGIN}${path}`,
    client_name: 'CIMD test client',
    redirect_uris: ['http://localhost/callback'],
    token_endpoint_auth_method: 'none',
  });
}

documents['/valid'] = (_req, res) => res.end(clientDocument('/valid'));
documents['/valid-target'] = (_req, res) => res.end(clientDocument('/redirect-to-valid'));

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

// Another process can take the port between the probe closing and the server binding it.
async function startServer(peerPort, attemptsLeft = 3) {
  try {
    return await launchServer(peerPort);
  } catch (error) {
    if (attemptsLeft <= 1 || !error.message.includes('EADDRINUSE')) {
      throw error;
    }
    return startServer(peerPort, attemptsLeft - 1);
  }
}

async function launchServer(peerPort) {
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const { AUTH_STORE_PATH: _ignored, ...env } = process.env;
  const child = spawn(process.execPath, ['--import', STUB, ENTRY], {
    env: {
      ...env,
      CIMD_PEER_PORT: String(peerPort),
      MCP_TRANSPORT: 'http',
      MCP_AUTH: 'true',
      MCP_PORT: String(port),
      MCP_BASE_URL: origin,
      MCP_AUTH_SECRET: SECRET,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = once(child, 'exit');
  let log = '';
  await new Promise((resolve, reject) => {
    child.stderr.on('data', (chunk) => {
      log += chunk;
      if (log.includes('listening on')) {
        resolve();
      }
    });
    child.once('close', () => reject(new Error(`Server did not start: ${log}`)));
  });
  return {
    origin,
    log: () => log,
    async stop() {
      child.kill('SIGTERM');
      await exited;
    },
  };
}

function authorizeUrl(origin, clientId, params = {}) {
  const url = new URL('/authorize', origin);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    code_challenge: PKCE_CHALLENGE,
    code_challenge_method: 'S256',
    ...params,
  });
  return url;
}

async function assertHealthy(origin) {
  const health = await fetch(`${origin}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
}

describe('HTTP server with client metadata documents', { concurrency: true }, () => {
  let peer;

  before(async () => {
    peer = http.createServer((req, res) => documents[req.url](req, res));
    peer.listen(0, '127.0.0.1');
    await once(peer, 'listening');
  });

  after(() => {
    peer.closeAllConnections();
    peer.close();
  });

  async function withServer(run) {
    const server = await startServer(peer.address().port);
    try {
      await run(server);
    } finally {
      await server.stop();
    }
  }

  const failures = [
    ['a redirect to a private address', '/redirect-private', /private or blocked address/],
    ['a redirect to a URL with credentials', '/redirect-credentials', /must be an HTTPS URL/],
    ['a refused redirect with an unfinished body', '/redirect-unfinished', /private or blocked address/],
    ['a redirect to a document that times out', '/redirect-to-stalled', /aborted/],
    ['a body that is not JSON', '/not-json', /not valid JSON/],
    ['an oversized body', '/oversized', /too large/],
    ['an oversized declared length', '/oversized-declared', /too large/],
    ['a bad status', '/bad-status', /CIMD fetch failed: 500/],
    ['a bad status with an unfinished body', '/bad-status-unfinished', /CIMD fetch failed: 500/],
    ['a response that never starts', '/stalled-headers', /aborted/],
    ['a body that never finishes', '/stalled-body', /aborted/],
  ];

  for (const [name, path, reason] of failures) {
    it(`rejects ${name} and keeps running`, () => withServer(async ({ origin, log }) => {
      const response = await fetch(authorizeUrl(origin, `${CLIENT_ORIGIN}${path}`), {
        signal: AbortSignal.timeout(REQUEST_DEADLINE_MS),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, 'invalid_client');
      assert.match(log(), reason);
      await assertHealthy(origin);
    }));
  }

  for (const path of ['/valid', '/redirect-to-valid']) {
    it(`shows the login page for the document at ${path}`, () => withServer(async ({ origin }) => {
      const response = await fetch(authorizeUrl(origin, `${CLIENT_ORIGIN}${path}`), {
        signal: AbortSignal.timeout(REQUEST_DEADLINE_MS),
      });
      assert.equal(response.status, 200);
      assert.ok(pendingIdFromLoginHtml(await response.text()));
      await assertHealthy(origin);
    }));
  }

  it('completes sign-in with a client metadata document', () => withServer(async ({ origin }) => {
    const { tokens } = await completeOAuthHandshake(origin, SECRET, {
      clientId: `${CLIENT_ORIGIN}/valid`,
      redirectUri: 'http://localhost:3118/callback',
    });
    assert.ok(tokens.access_token);
  }));

  it('rejects login fields that are not text and keeps running', () => withServer(async ({ origin }) => {
    const login = await fetch(authorizeUrl(origin, `${CLIENT_ORIGIN}/valid`));
    const pendingId = pendingIdFromLoginHtml(await login.text());
    const notText = { toString: null };
    const response = await fetch(`${origin}/authorize/callback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_id: pendingId, secret: notText }),
    });
    assert.equal(response.status, 400);
    await assertHealthy(origin);
  }));
});
