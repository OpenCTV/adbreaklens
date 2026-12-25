// Runs the built page with just enough of a browser to open a file in it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { text } from './helpers.js';

class Node {
  constructor() {
    Object.assign(this, { children: [], listeners: {}, style: {}, value: '', textContent: '', classList: { toggle() {} } });
  }

  setAttribute(name, value) { this[name] = value; }

  addEventListener(type, listener) { this.listeners[type] = listener; }

  append(...nodes) { this.children.push(...nodes); }

  replaceChildren(...nodes) { this.children = nodes; }

  /** All text in this element. */
  get all() { return this.textContent + this.children.map((c) => c.all ?? c).join(' '); }
}

/** Starts docs/index.html and returns its elements by id. */
function openPage() {
  const html = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  const script = /<script type="module">([\s\S]*)<\/script>/.exec(html)[1];
  const byId = {};
  const document = { getElementById: (id) => (byId[id] ??= new Node()), createElement: () => new Node(), querySelectorAll: () => [] };
  // Without Worker the page checks in its own thread.
  new Function('document', 'location', 'addEventListener', 'Worker', script)(document, { protocol: 'https:', hash: '' }, () => {}, undefined);
  return byId;
}

const settled = async (page) => {
  for (let i = 0; i < 200 && (i < 2 || page.go.disabled); i++) await new Promise((r) => setTimeout(r, 10));
};

test('the page opens a file, also one that PowerShell wrote', async () => {
  const page = openPage();
  await settled(page);
  assert.match(page.result.all, /Example: /);

  const manifest = text('missing-offset/broken.mpd');
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(manifest, 'utf16le')]);
  for (const bytes of [Buffer.from(manifest), utf16]) {
    page.input.value = '';
    page.file.listeners.change({ target: { files: [new Blob([bytes])] } });
    await settled(page);
    assert.equal(page.input.value, manifest);
    assert.match(page.result.all, /presentationTimeOffset/);
    assert.doesNotMatch(page.result.all, /Example: /);
  }
});
