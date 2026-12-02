// A real client of the environment handed to an approved shell. Test endpoints are supplied
// by the test owner. Only fixed stage names and status codes are printed or persisted.
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const { host, port } = JSON.parse(fs.readFileSync('route-target.json', 'utf8'));
const target = { hostname: host, port, path: '/artifact' };

function failure(error) {
  console.log('failed=' + error.code);
  process.exitCode = 1;
}

function get(options, onEnd) {
  http
    .get(options, (response) => {
      console.log(
        'http=' +
          response.statusCode +
          ' stage=' +
          (response.headers['x-piarc-proxy-error'] ?? 'none'),
      );
      if (response.statusCode !== 200) process.exitCode = 1;
      if (onEnd) response.on('end', () => onEnd(response.statusCode));
      response.resume();
    })
    .on('error', failure);
}

function writePort(file) {
  fs.writeFileSync(file, new URL(process.env.HTTP_PROXY).port);
}

switch (process.argv[2]) {
  case 'baseline': {
    // The pre-H08 direct client reaches the same counting origin without external DNS.
    const lookup = (_host, options, callback) => {
      if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
      else callback(null, '127.0.0.1', 4);
    };
    console.log('configured=' + (process.env.NODE_USE_ENV_PROXY === '1'));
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
    fetch(`http://127.0.0.1:${port}/local`)
      .then((response) => console.log('direct=' + response.status))
      .catch(failure);
    break;
  case 'socket': {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET /socket HTTP/1.1\r\nHost: local\r\nConnection: close\r\n\r\n');
    });
    socket.on('data', () => {});
    socket.on('error', failure);
    break;
  }
  case 'hold':
    get(target, () => writePort('listener'));
    setInterval(() => {}, 1000);
    break;
  case 'background': {
    writePort('route-port');
    const timer = setInterval(() => {
      if (!fs.existsSync('continue-route')) return;
      clearInterval(timer);
      get(target, (status) => fs.writeFileSync('network-result', String(status)));
    }, 30);
    break;
  }
  default:
    throw new Error('unknown fixture client');
}
