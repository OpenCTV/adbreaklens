// A small XML reader that keeps line numbers, so findings can point at the
// line in the manifest. It covers what MPDs use: elements, attributes, text,
// CDATA, comments, processing instructions and the standard entities.

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

export class XmlError extends Error {
  constructor(message, line) {
    super(`${message} (line ${line})`);
    this.line = line;
  }
}

function decode(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, name) => {
    if (name[0] !== '#') return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : all;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

const local = (name) => name.slice(name.indexOf(':') + 1);

const NO_PREFIXES = Object.freeze(Object.create(null));

// From this many children on, looking them up by name uses an index.
const MANY = 16;

export class XmlNode {
  constructor(name, attrs, line, prefixes = NO_PREFIXES) {
    this.name = local(name);
    this.attrs = attrs;
    this.prefixes = prefixes;
    this.namespace = prefixes[name.includes(':') ? name.slice(0, name.indexOf(':')) : ''] ?? '';
    this.line = line;
    this.children = [];
    this.text = '';
  }
  attr(name) {
    return this.attrs[name];
  }
  /** Children with this name. The list is shared, so do not change it. */
  all(name) {
    if (this.children.length < MANY) return this.children.filter((c) => c.name === name);
    return this.index().get(name) ?? [];
  }
  first(name) {
    if (this.children.length < MANY) return this.children.find((c) => c.name === name);
    return this.index().get(name)?.[0];
  }
  /** Each Representation asks its AdaptationSet again, so a long list of them is sorted by name once. */
  index() {
    if (this.indexed !== this.children.length) {
      this.byName = new Map();
      for (const c of this.children) {
        if (this.byName.has(c.name)) this.byName.get(c.name).push(c);
        else this.byName.set(c.name, [c]);
      }
      this.indexed = this.children.length;
    }
    return this.byName;
  }
  /** Every descendant with this local name, in document order. */
  deep(name, out = []) {
    for (const c of this.children) {
      if (c.name === name) out.push(c);
      c.deep(name, out);
    }
    return out;
  }
}

const ATTR_NAME = /[^\s=\/]+/g;
const EQUALS = /\s*=\s*/y;
// Real manifests nest about 10 levels deep.
const MAX_DEPTH = 100;

/**
 * Reads each character a fixed number of times, whatever the tag contains.
 * `prefixes` maps namespace prefixes to namespaces, and is only copied when
 * the tag declares one.
 */
function readAttributes(body, from, outer) {
  const attrs = Object.create(null);
  let prefixes = outer;
  const done = () => ({ attrs, prefixes });
  let pos = from;
  for (;;) {
    ATTR_NAME.lastIndex = pos;
    const name = ATTR_NAME.exec(body)?.[0];
    if (!name) return done();
    pos = EQUALS.lastIndex = ATTR_NAME.lastIndex;
    if (!EQUALS.test(body)) continue;
    pos = EQUALS.lastIndex;
    const quote = body[pos];
    if (quote !== '"' && quote !== "'") continue;
    const end = body.indexOf(quote, pos + 1);
    if (end < 0) return done();
    const value = decode(body.slice(pos + 1, end));
    if (/^xmlns(:|$)/.test(name)) {
      if (prefixes === outer) prefixes = Object.create(outer);
      prefixes[name.slice(6)] = value;
    } else attrs[local(name)] = value;
    pos = end + 1;
  }
}

export function parseXml(source) {
  const src = source.replace(/^\uFEFF/, '');
  let pos = 0;
  let line = 1;
  let counted = 0;
  const lineAt = (i) => {
    for (; counted < i; counted++) if (src.charCodeAt(counted) === 10) line++;
    return line;
  };
  const until = (token, from, what) => {
    const end = src.indexOf(token, from);
    if (end < 0) throw new XmlError(`${what} is never closed`, lineAt(from));
    return end;
  };

  const root = new XmlNode('#document', {}, 1);
  const stack = [root];
  while (pos < src.length) {
    const lt = src.indexOf('<', pos);
    const top = stack[stack.length - 1];
    if (lt < 0) {
      if (src.slice(pos).trim()) throw new XmlError('Text after the last tag', lineAt(pos));
      break;
    }
    if (lt > pos) top.text += decode(src.slice(pos, lt));
    if (src.startsWith('<!--', lt)) {
      pos = until('-->', lt, 'A comment') + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = until(']]>', lt, 'A CDATA section');
      top.text += src.slice(lt + 9, end);
      pos = end + 3;
    } else if (src.startsWith('<?', lt)) {
      pos = until('?>', lt, 'A processing instruction') + 2;
    } else if (src.startsWith('<!', lt)) {
      pos = until('>', lt, 'A declaration') + 1;
    } else if (src[lt + 1] === '/') {
      const end = until('>', lt, 'A closing tag');
      const name = local(src.slice(lt + 2, end).trim());
      if (stack.length === 1 || top.name !== name) {
        const open = stack.length === 1 ? 'nothing is open' : `<${top.name}> from line ${top.line} is still open`;
        throw new XmlError(`</${name}> closes the wrong element: ${open}`, lineAt(lt));
      }
      stack.pop();
      pos = end + 1;
    } else {
      // A '>' inside a quoted attribute value does not end the tag.
      let end = lt + 1;
      for (let quote = ''; ; end++) {
        const c = src[end];
        if (c === undefined) throw new XmlError('A tag is never closed', lineAt(lt));
        if (quote) quote = c === quote ? '' : quote;
        else if (c === '"' || c === "'") quote = c;
        else if (c === '>') break;
      }
      const body = src.slice(lt + 1, end);
      const selfClosing = body.endsWith('/');
      const name = body.match(/^[^\s\/>]+/)?.[0];
      if (!name) throw new XmlError('A tag has no name', lineAt(lt));
      const { attrs, prefixes } = readAttributes(body, name.length, top.prefixes);
      const node = new XmlNode(name, attrs, lineAt(lt), prefixes);
      top.children.push(node);
      if (!selfClosing) stack.push(node);
      if (stack.length > MAX_DEPTH) throw new XmlError(`Elements are nested more than ${MAX_DEPTH} deep`, node.line);
      pos = end + 1;
    }
  }
  if (stack.length > 1) {
    const open = stack[stack.length - 1];
    throw new XmlError(`<${open.name}> is never closed. The manifest looks cut off`, open.line);
  }
  if (!root.children.length) throw new XmlError('No XML element found', 1);
  return root.children[0];
}
