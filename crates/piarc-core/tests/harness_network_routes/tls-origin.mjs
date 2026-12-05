// An isolated TLS origin for real Node clients and Core's locked downloader. All event
// values are fixed stage names. The request URL and credentials never enter the log.
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

const [certs, events] = process.argv.slice(2);
if (!certs || !events) throw new Error('Expected a certificate directory and an event file');

/** @param {'request' | 'npmPing' | 'npmMetadata' | 'otherPath' | 'rangeResume' | 'tcp' | 'tlsError'} event */
const note = (event) => {
  fs.appendFileSync(events, event + '\n');
};

/** @param {import('node:net').Server} listener */
function listeningPort(listener) {
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Expected a listening TCP server');
  return address.port;
}

// Optional path-indexed responses exercise a real HTTPS client against an offline API.
const routesFile = path.join(path.dirname(events), 'api-responses.json');
/** @type {unknown} */
const fixtureRoutes = fs.existsSync(routesFile)
  ? JSON.parse(fs.readFileSync(routesFile, 'utf8'))
  : null;

const server = https.createServer(
  {
    cert: fs.readFileSync(path.join(certs, 'server.test.crt')),
    key: fs.readFileSync(path.join(certs, 'server.test.key')),
  },
  (req, res) => {
    note('request');
    const url = req.url ?? '';
    note(
      url.startsWith('/-/ping') ? 'npmPing' : url.startsWith('/npm') ? 'npmMetadata' : 'otherPath',
    );
    if (fixtureRoutes !== null && typeof fixtureRoutes === 'object') {
      const pathname = new URL(url, 'https://models.test').pathname;
      const route = Object.getOwnPropertyDescriptor(fixtureRoutes, pathname);
      if (!route || typeof route.value !== 'string') res.writeHead(404).end();
      else res.writeHead(200, { 'Content-Type': 'application/json' }).end(route.value);
      return;
    }
    const port = listeningPort(server);
    const redirects = new Map([
      ['/redirect', `https://cdn.models.test:${String(port)}/artifact`],
      [
        '/wrong-port',
        `https://models.test:${String(port === 65535 ? port - 1 : port + 1)}/artifact`,
      ],
      ['/foreign', `https://other.test:${String(port)}/artifact`],
    ]);
    if (url === '/wait') return;
    if (url === '/partial') {
      if (req.headers.range === 'bytes=1-') {
        note('rangeResume');
        res.writeHead(206, { 'Content-Range': 'bytes 1-1/2', 'Content-Length': 1 }).end('}');
      } else {
        res.writeHead(200, { 'Content-Length': 2 });
        res.write('{');
      }
      return;
    }
    const redirect = redirects.get(url);
    if (redirect !== undefined) {
      res.writeHead(302, { Location: redirect }).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 2 });
      res.end('{}');
    }
  },
);
server.on('connection', () => {
  note('tcp');
});
server.on('tlsClientError', () => {
  note('tlsError');
});
server.listen(0, '127.0.0.1', () => {
  console.log(listeningPort(server));
});
