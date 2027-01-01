import test from 'node:test';
import assert from 'node:assert/strict';
import { runInBackground } from '../web/background.js';

const job = { input: 'hello', older: '', secure: false };
class Fake {
  constructor() { Fake.last = this; }
  postMessage() { this.act?.(); }
  terminate() { this.stopped = true; }
}

test('a worker that stops answering is stopped', async () => {
  const { error } = await runInBackground(job, '', { WorkerClass: Fake, tick: 1 });
  assert.match(error.message, /too long/);
  assert.ok(Fake.last.stopped);
});

test('without workers the check still runs', async () => {
  class Refused { constructor() { throw new Error('policy'); } }
  class FailsLater extends Fake { act() { setTimeout(() => this.onerror({}), 1); } }
  for (const WorkerClass of [Refused, FailsLater]) assert.match((await runInBackground(job, '', { WorkerClass })).error.message, /does not look like/);
});
