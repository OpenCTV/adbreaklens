// Runs the check in a worker, so that no manifest can freeze the page.

import { runCheck } from './run.js';

const MAX_MISSED = 15;
const STUCK = { error: { message: 'This manifest takes too long to check, so the check was stopped. Please report it with the manifest attached.' } };
let stopLast = () => {};

/** Resolves like runCheck. Starting a check stops the one before it. */
export function runInBackground(job, source, { WorkerClass = globalThis.Worker, tick = 1000 } = {}) {
  stopLast();
  return new Promise((resolve) => {
    let worker;
    let started = false;
    let missed = 0;
    let timer;
    const stop = () => {
      clearInterval(timer);
      worker?.terminate();
    };
    const finish = (result) => {
      stop();
      resolve(result);
    };
    // Some sites that host this page do not allow workers.
    const withoutWorker = () => {
      stop();
      runCheck(job).then(resolve);
    };
    stopLast = stop;
    try {
      const address = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      worker = new WorkerClass(address);
      worker.onmessage = ({ data }) => {
        URL.revokeObjectURL(address);
        started = true;
        missed = 0;
        if (data !== 'beat') finish(data);
      };
      worker.onerror = (e) => {
        e.preventDefault?.();
        if (started) finish({ error: { message: 'The checker itself failed on this manifest. Please report it with the manifest attached.' } });
        else withoutWorker();
      };
      worker.postMessage(job);
      // Counts missed beats, not time, so that a sleeping computer is no fault.
      timer = setInterval(() => ++missed > MAX_MISSED && finish(STUCK), tick);
    } catch {
      withoutWorker();
    }
  });
}
