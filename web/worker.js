import { runCheck } from './run.js';

// The page stops this worker when the beat stops, because then it is stuck.
setInterval(() => postMessage('beat'), 1000);
postMessage('beat');
onmessage = async ({ data }) => postMessage(await runCheck(data));
