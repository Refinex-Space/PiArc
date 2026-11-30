// Test-only synthesizer. Both hosted runners generate the same bilingual workload locally.
// The package and generated audio are never included in the desktop bundle.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { isRecord } from '../../lib/repo.mjs';
import { wav } from '../../speech/eval.mjs';

/** @typedef {{samplerate:number, set_voice:(name:string,language:string)=>number,
 * synthesize:(text:string, cb:(chunk:Int16Array)=>number)=>void}} Worker */
/** @typedef {(options:{getPreloadedPackage:()=>ArrayBuffer})=>Promise<{
 * eSpeakNGWorker: new () => Worker}>} Load */

/** @param {unknown} value @returns {value is {default: Load}} */
function isSynthesizer(value) {
  return isRecord(value) && typeof value.default === 'function';
}

export async function performanceSynthesizer() {
  const entry = createRequire(import.meta.url).resolve('@echogarden/espeak-ng-emscripten');
  /** @type {unknown} */
  const module = await import(pathToFileURL(entry).href);
  if (!isSynthesizer(module)) throw new Error('Invalid speech fixture module');
  const bytes = Uint8Array.from(await readFile(path.join(path.dirname(entry), 'espeak-ng.data')));
  const engine = await module.default({ getPreloadedPackage: () => bytes.buffer });
  const worker = new engine.eSpeakNGWorker();
  /** @param {{locale:string,text:string}} item @param {string} file */
  return async function synthesize(item, file) {
    const voice = item.locale.startsWith('zh') ? 'cmn' : 'en-us';
    if (worker.set_voice('', voice) !== 0) throw new Error('Missing performance voice: ' + voice);
    /** @type {number[]} */
    const samples = [];
    worker.synthesize(item.text, (chunk) => {
      for (const sample of chunk) samples.push(sample / 32768);
      return 0;
    });
    if (!samples.length) throw new Error('Speech synthesizer returned no audio');
    const ratio = worker.samplerate / 16000;
    const resampled = Array.from({ length: Math.floor(samples.length / ratio) }, (_, i) => {
      const at = i * ratio;
      const index = Math.floor(at);
      const left = samples[index] ?? 0;
      return left + (at - index) * ((samples[index + 1] ?? left) - left);
    });
    await writeFile(file, wav(resampled));
  };
}
