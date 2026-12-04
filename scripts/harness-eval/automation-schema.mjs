import { isRecord } from '../lib/repo.mjs';
// Export the product's native tool definitions for the local, synthetic intent evaluation.
import { build } from 'esbuild';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.resolve(import.meta.dirname, '../..');
const tmp = path.join(root, 'tmp');
await mkdir(tmp, { recursive: true });
const dir = await mkdtemp(path.join(tmp, 'automation-schema-'));
try {
  const file = path.join(dir, 'schema.mjs');
  await build({
    stdin: {
      contents: `
 import { automationCreateTool,automationTool } from './agent-host/src/harness/automation.ts';
 import { CoreBridge } from './agent-host/src/runtime/core-bridge.ts';
 import {DEFAULT_PROFILE} from './agent-host/src/tools/profile.ts';
 const bridge=new CoreBridge(()=>{throw new Error('Schema export cannot execute tools')});
 const tools=[automationCreateTool(bridge,'fixture'),automationTool(bridge,'fixture')];
 const envelope=(name,description,parameters)=>({type:'function',function:{name,description,parameters}});
 export default [...tools.map(t=>envelope(t.name,t.description,t.parameters)),...['Read','Bash','TodoWrite'].map(k=>envelope(k,DEFAULT_PROFILE[k].description,{type:'object',properties:k==='Read'?{path:{type:'string'}}:k==='Bash'?{command:{type:'string'}}:{todos:{type:'array',items:{type:'string'}}}}))];
 `,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile: file,
  });
  const module = /** @type {unknown} */ (await import(pathToFileURL(file).href));
  if (!isRecord(module) || !Array.isArray(module.default))
    throw Error('Invalid exported tool declarations');
  const text = JSON.stringify(module.default, null, 2) + '\n';
  if (process.argv[2]) await writeFile(process.argv[2], text);
  else process.stdout.write(text);
} finally {
  await rm(dir, { recursive: true, force: true });
}
