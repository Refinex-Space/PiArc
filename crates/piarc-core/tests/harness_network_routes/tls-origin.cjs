// An isolated TLS origin for real Node clients and Core's locked downloader. All event
// values are fixed stage names. The request URL and credentials never enter the log.
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const [certs, events] = process.argv.slice(2);
const note = (event) => fs.appendFileSync(events, event + '\n');
const server = https.createServer(
  {
    cert: fs.readFileSync(path.join(certs, 'server.test.crt')),
    key: fs.readFileSync(path.join(certs, 'server.test.key')),
  },
  (req, res) => {
    note('request');
    note(
      req.url.startsWith('/-/ping')
        ? 'npmPing'
        : req.url.startsWith('/npm')
          ? 'npmMetadata'
          : 'otherPath',
    );
    const port = server.address().port;
    const redirects = {
      '/redirect': `https://cdn.models.test:${port}/artifact`,
      '/wrong-port': `https://models.test:${port === 65535 ? port - 1 : port + 1}/artifact`,
      '/foreign': `https://other.test:${port}/artifact`,
    };
    if (req.url === '/wait') return;
    if (req.url === '/partial') {
      if (req.headers.range === 'bytes=1-') {
        note('rangeResume');
        res.writeHead(206, { 'Content-Range': 'bytes 1-1/2', 'Content-Length': 1 }).end('}');
      } else {
        res.writeHead(200, { 'Content-Length': 2 });
        res.write('{');
      }
      return;
    }
    if (Object.hasOwn(redirects, req.url)) {
      res.writeHead(302, { Location: redirects[req.url] }).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': 2 });
      res.end('{}');
    }
  },
);
server.on('connection', () => note('tcp'));
server.on('tlsClientError', () => note('tlsError'));
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
