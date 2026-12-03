// A real client of the environment handed to an approved shell. Test endpoints are supplied
// by the test owner. Only fixed stage names and status codes are printed or persisted.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** @type {unknown} */
const endpoint = JSON.parse(fs.readFileSync('route-target.json', 'utf8'));
if (
  typeof endpoint !== 'object' ||
  endpoint === null ||
  !('host' in endpoint) ||
  typeof endpoint.host !== 'string' ||
  !('port' in endpoint) ||
  typeof endpoint.port !== 'number'
) {
  throw new Error('Expected a host and numeric port in the fixture target');
}
const { host, port } = endpoint;
const target = { hostname: host, port, path: '/artifact' };

/** @param {unknown} error */
function failure(error) {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'unknown';
  console.log('failed=' + code);
  process.exitCode = 1;
}

/**
 * @param {import('node:http').RequestOptions} options
 * @param {(status: number | undefined) => void} [onEnd]
 */
function get(options, onEnd) {
  http
    .get(options, (response) => {
      const header = response.headers['x-piarc-proxy-error'];
      const stage = Array.isArray(header) ? header.join(',') : (header ?? 'none');
      console.log(`http=${String(response.statusCode)} stage=${stage}`);
      if (response.statusCode !== 200) process.exitCode = 1;
      if (onEnd)
        response.on('end', () => {
          onEnd(response.statusCode);
        });
      response.resume();
    })
    .on('error', failure);
}

/** @param {string} file */
function writePort(file) {
  const proxy = process.env.HTTP_PROXY;
  if (!proxy) throw new Error('Expected a Core proxy endpoint for this process');
  fs.writeFileSync(file, new URL(proxy).port);
}

switch (process.argv[2]) {
  case 'baseline': {
    // The pre-H08 direct client reaches the same counting origin without external DNS.
    /** @type {import('node:net').LookupFunction} */
    const lookup = (_host, options, callback) => {
      if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
      else callback(null, '127.0.0.1', 4);
    };
    console.log('configured=' + String(process.env.NODE_USE_ENV_PROXY === '1'));
    get({ ...target, lookup });
    break;
  }
  case 'http':
    get(target);
    break;
  case 'https':
    https.get(target, (response) => response.resume()).on('error', failure);
    break;
  case 'local':
    fetch(`http://127.0.0.1:${String(port)}/local`)
      .then((response) => {
        console.log('direct=' + String(response.status));
      })
      .catch(failure);
    break;
  case 'socket': {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET /socket HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n');
    });
    socket.resume();
    socket.on('error', failure);
    break;
  }
  case 'hold':
    get(target, () => {
      writePort('listener');
    });
    setInterval(() => {
      // Keep this process alive until Core cancels or stops it.
    }, 1000);
    break;
  case 'background': {
    writePort('route-port');
    const timer = setInterval(() => {
      if (!fs.existsSync('continue-route')) return;
      clearInterval(timer);
      get(target, (status) => {
        fs.writeFileSync('network-result', String(status));
      });
    }, 30);
    break;
  }
  default:
    throw new Error('unknown fixture client');
}
