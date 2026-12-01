// Build the isolated environment driver as a self-contained Node entry. This module is
// packaged beside the runtime. No driver dependency is imported into the model Agent Host.
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isBuiltin } from 'node:module';
import { build } from 'esbuild';
import { repoRoot, isMain } from '../lib/repo.mjs';

export async function buildEnvironmentDriver() {
  const directory = path.join(repoRoot, 'packages', 'environment-driver', 'dist', 'bundle');
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: ['packages/environment-driver/src/main.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    plugins: [
      {
        name: 'oracle-thin-fixed-endpoint',
        setup(build) {
          build.onResolve({ filter: /^piarc:oracle-socket$/ }, () => ({
            path: path.join(repoRoot, 'packages/environment-driver/src/oracle-socket.ts'),
          }));
          build.onLoad(
            {
              filter:
                /oracledb[\\/]lib[\\/]thin[\\/]sqlnet[\\/](ntTcp|navNodes|networkSession)\.js$/,
            },
            async ({ path: file }) => {
              const code = await readFile(file, 'utf8');
              const [marker, replacement] = file.endsWith('ntTcp.js')
                ? [
                    'net.connect(address.port, address.host,',
                    'require("piarc:oracle-socket").connect(address.port, address.host, address.hostname,',
                  ]
                : file.endsWith('navNodes.js')
                  ? [
                      'addresses = await dnsPromises.lookup(this.host, options);',
                      'addresses = require("piarc:oracle-socket").addresses(this.host);',
                    ]
                  : ['const MAX_REDIRECTS = 2;', 'const MAX_REDIRECTS = 0;'];
              if (!marker || !replacement || code.split(marker).length !== 2)
                throw new Error('Review Oracle Thin networking after upgrade');
              let contents = code.replace(marker, replacement);
              if (file.endsWith('ntTcp.js')) {
                // PiArc accepts only a CA certificate. Thin normally also installs its wallet
                // as a client private key, which rejects a certificate-only trust anchor.
                const clientIdentity = /cert: this\.atts\.wallet,\n\s*key: this\.atts\.wallet,/gu;
                if ([...contents.matchAll(clientIdentity)].length !== 2)
                  throw new Error(
                    'Review Oracle Thin wallet handling for connection and renegotiation',
                  );
                contents = contents.replace(clientIdentity, '');
              }
              return { contents, loader: 'js' };
            },
          );
        },
      },
      {
        // mysql2 3.26.0 omits TLS "host" when it upgrades a custom stream. Without
        // SNI, Node otherwise checks localhost for an IP-literal endpoint. Preserve
        // the configured identity independently of the IP selected for TCP (ADR-0120).
        name: 'mysql2-verify-configured-host',
        setup(build) {
          build.onLoad(
            { filter: /mysql2[\\/]lib[\\/]base[\\/]connection\.js$/ },
            async ({ path: file }) => {
              const source = await readFile(file, 'utf8');
              const marker = 'socket: this.stream,\n        servername,';
              if (source.split(marker).length !== 2)
                throw new Error('Review TLS host binding after the mysql2 upgrade');
              return {
                contents: source.replace(
                  marker,
                  'socket: this.stream,\n        host: this.config.host,\n        servername,',
                ),
                loader: 'js',
              };
            },
          );
        },
      },
      {
        name: 'omit-optional-debug-highlighter',
        setup(build) {
          build.onResolve({ filter: /^cardinal$/ }, () => ({
            path: 'highlight',
            namespace: 'optional-debug',
          }));
          build.onLoad({ filter: /.*/, namespace: 'optional-debug' }, () => ({
            contents: "throw new Error('debug highlighter unavailable');",
            loader: 'js',
          }));
        },
      },
    ],
    banner: {
      js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);",
    },
    outfile: 'environment-driver.mjs',
    legalComments: 'eof',
    minify: true,
    metafile: true,
    write: false,
  });
  for (const output of Object.values(result.metafile.outputs)) {
    for (const dependency of output.imports) {
      if (dependency.external && !isBuiltin(dependency.path))
        throw new Error('External dependency in environment driver: ' + dependency.path);
    }
  }
  const file = result.outputFiles[0];
  if (!file) throw new Error('Missing environment driver bundle');
  const hash = createHash('sha256').update(file.contents).digest('hex');
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, hash + '.mjs'), file.contents);
  await writeFile(path.join(directory, 'sha256'), hash + '\n');
  return { directory, hash };
}
if (isMain(import.meta.url)) await buildEnvironmentDriver();
