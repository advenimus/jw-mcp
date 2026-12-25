// Routes the server's TLS connections to a local plain-HTTP peer, so tests need no certificate or internet.
import { syncBuiltinESMExports } from 'node:module';
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';

const PUBLIC_ADDRESS = '93.184.215.14';
const PRIVATE_ADDRESS = '10.0.0.1';

dns.lookup = async (hostname) => [
  { address: hostname === 'private.test' ? PRIVATE_ADDRESS : PUBLIC_ADDRESS, family: 4 },
];

tls.connect = () => {
  const socket = net.connect(Number(process.env.CIMD_PEER_PORT), '127.0.0.1');
  socket.once('connect', () => socket.emit('secureConnect'));
  return socket;
};

syncBuiltinESMExports();
