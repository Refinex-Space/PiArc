// The parent Node test runner calls this second reporter in addition to the selected reporter.
// Only file summaries count, since Node also emits a synthetic pass for a file with no tests.
/** @param {AsyncIterable<{type:string,data:{file?:string,counts:{passed:number,failed:number,cancelled:number,skipped:number,todo:number}}}>} events */
export default async function* verification(events) {
  const result = {
    runner: 'nodeTest',
    version: process.versions.node,
    passed: 0,
    failed: 0,
    cancelled: 0,
    skipped: 0,
  };
  let complete = false;
  for await (const { type, data } of events) {
    if (type !== 'test:summary') continue;
    if (!data.file) {
      complete = true;
      continue;
    }
    result.passed += data.counts.passed;
    result.failed += data.counts.failed;
    result.cancelled += data.counts.cancelled;
    result.skipped += data.counts.skipped + data.counts.todo;
  }
  if (complete) yield '__PIARC_FRAME__' + JSON.stringify(result) + '\n';
}
