import { expect, test } from 'bun:test';
import { runInNewContext } from 'node:vm';
import { renderNappletRealmLock } from '../realm-lock.ts';

function fakeDomRealm(withTrustedTypes: boolean) {
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const policies = new Map<
    string,
    {
      createHTML: (input: string, ...rest: unknown[]) => string;
      createScript: (input: string) => string;
      createScriptURL: (input: string) => string;
    }
  >();

  class FakeNode {
    _nodeValue = '';
    _textContent = '';
    get nodeValue() {
      return this._nodeValue;
    }
    set nodeValue(v: string) {
      this._nodeValue = String(v);
    }
    get textContent() {
      return this._textContent;
    }
    set textContent(v: string) {
      this._textContent = String(v);
    }
  }

  class FakeAttr extends FakeNode {
    localName: string;
    name: string;
    ownerElement: FakeElement | null;
    _value: string;
    constructor(name: string, value = '', ownerElement: FakeElement | null = null) {
      super();
      this.name = name;
      this.localName = name.toLowerCase();
      this._value = value;
      this.ownerElement = ownerElement;
    }
    get value() {
      return this._value;
    }
    set value(v: string) {
      this._value = String(v);
    }
  }

  class FakeTokenList {
    tokens: string[] = [];
    get value() {
      return this.tokens.join(' ');
    }
    set value(v: string) {
      this.tokens = String(v).split(/\s+/).filter(Boolean);
    }
    add(...items: string[]) {
      this.tokens.push(...items);
    }
    toggle(token: string) {
      const idx = this.tokens.indexOf(token);
      if (idx >= 0) this.tokens.splice(idx, 1);
      else this.tokens.push(token);
      return idx < 0;
    }
    replace(oldToken: string, newToken: string) {
      const idx = this.tokens.indexOf(oldToken);
      if (idx >= 0) this.tokens[idx] = newToken;
      return idx >= 0;
    }
  }

  class FakeNamedNodeMap {
    items = new Map<string, FakeAttr>();
    setNamedItem(attr: FakeAttr) {
      this.items.set(attr.localName, attr);
      return attr;
    }
    setNamedItemNS(attr: FakeAttr) {
      this.items.set(attr.localName, attr);
      return attr;
    }
  }

  class FakeElement extends FakeNode {
    localName: string;
    namespaceURI: string | null;
    attrs = new Map<string, string>();
    shadowRoot: null = null;
    _innerHTML = '';
    _outerHTML = '';
    constructor(tag: string, ns: string | null = HTML_NS) {
      super();
      this.localName = tag.toLowerCase();
      this.namespaceURI = ns;
    }
    getAttribute(name: string) {
      return this.attrs.get(name.toLowerCase()) ?? null;
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name.toLowerCase(), String(value));
    }
    setAttributeNS(_ns: string | null, name: string, value: string) {
      this.attrs.set(name.split(':').pop()!.toLowerCase(), String(value));
    }
    setAttributeNode(attr: FakeAttr) {
      this.attrs.set(attr.localName, attr.value);
      return attr;
    }
    setAttributeNodeNS(attr: FakeAttr) {
      this.attrs.set(attr.localName, attr.value);
      return attr;
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(v: string) {
      if (withTrustedTypes) {
        const def = policies.get('default');
        if (def) v = def.createHTML(v, 'TrustedHTML', 'Element innerHTML');
      }
      this._innerHTML = String(v);
    }
    get outerHTML() {
      return this._outerHTML;
    }
    set outerHTML(v: string) {
      if (withTrustedTypes) {
        const def = policies.get('default');
        if (def) v = def.createHTML(v, 'TrustedHTML', 'Element outerHTML');
      }
      this._outerHTML = String(v);
    }
    insertAdjacentHTML(_pos: string, html: string) {
      if (withTrustedTypes) {
        const def = policies.get('default');
        if (def) html = def.createHTML(html, 'TrustedHTML', 'Element insertAdjacentHTML');
      }
      this._innerHTML += html;
    }
    setHTMLUnsafe(html: string) {
      this._innerHTML = String(html);
    }
  }

  class FakeLinkElement extends FakeElement {
    _relList = new FakeTokenList();
    constructor() {
      super('link', HTML_NS);
    }
    get rel() {
      return this.getAttribute('rel') ?? '';
    }
    set rel(v: string) {
      this.setAttribute('rel', String(v));
    }
    get relList() {
      return this._relList;
    }
  }

  class FakeShadowRoot {
    _innerHTML = '';
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(v: string) {
      this._innerHTML = String(v);
    }
    setHTMLUnsafe(html: string) {
      this._innerHTML = String(html);
    }
  }

  class FakeRange {
    createContextualFragment(html: string) {
      return { html };
    }
  }

  class FakeDOMImplementation {
    createDocument(ns: string | null, qname: string) {
      return { ns, qname };
    }
  }

  class FakeDocument {
    implementation = new FakeDOMImplementation();
    elements: FakeElement[] = [];
    written: string[] = [];
    static parseHTMLUnsafe(html: string) {
      return { html };
    }
    createElement(tag: string) {
      const lower = String(tag).toLowerCase();
      return lower === 'link' ? new FakeLinkElement() : new FakeElement(lower, HTML_NS);
    }
    createElementNS(ns: string | null, qname: string) {
      const local = String(qname).split(':').pop()!.toLowerCase();
      return local === 'link' && ns === HTML_NS
        ? new FakeLinkElement()
        : new FakeElement(local, ns);
    }
    querySelectorAll() {
      return this.elements;
    }
    write(...chunks: string[]) {
      this.written.push(...chunks);
    }
    writeln(...chunks: string[]) {
      this.written.push(...chunks);
    }
  }

  class FakeDOMParser {
    parseFromString(html: string) {
      const doc = new FakeDocument();
      if (/<iframe/i.test(html)) doc.elements.push(new FakeElement('iframe', HTML_NS));
      const linkMatch = /<link[^>]*rel=["']([^"']+)["']/i.exec(html);
      if (linkMatch) {
        const link = new FakeLinkElement();
        link.attrs.set('rel', linkMatch[1]);
        doc.elements.push(link);
      }
      return doc;
    }
  }

  const ttProto = {
    createPolicy(
      name: string,
      rules: {
        createHTML: (input: string, ...rest: unknown[]) => string;
        createScript: (input: string) => string;
        createScriptURL: (input: string) => string;
      },
    ) {
      policies.set(name, rules);
      return { name, ...rules };
    },
  };
  const trustedTypes = withTrustedTypes ? Object.create(ttProto) : undefined;

  const realm: Record<string, unknown> = {
    document: new FakeDocument(),
    Document: FakeDocument,
    DOMImplementation: FakeDOMImplementation,
    DOMParser: FakeDOMParser,
    HTMLLinkElement: FakeLinkElement,
    DOMTokenList: FakeTokenList,
    Element: FakeElement,
    ShadowRoot: FakeShadowRoot,
    Range: FakeRange,
    NamedNodeMap: FakeNamedNodeMap,
    Attr: FakeAttr,
    Node: FakeNode,
    XSLTProcessor: class {},
    ...(trustedTypes ? { trustedTypes } : {}),
  };
  realm.globalThis = realm;
  runInNewContext(renderNappletRealmLock(), realm);
  return { realm, policies };
}

test('realm lock serializes self-contained without outer helpers and pins XSLTProcessor and DOM factories', () => {
  const code = renderNappletRealmLock();
  expect(code).not.toMatch(/__spread|__rest|__import/);

  const { realm } = fakeDomRealm(false);
  expect(realm.XSLTProcessor).toBeUndefined();
  const doc = realm.document as any;
  for (const tag of ['iframe', 'IFRAME', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe']) {
    expect(() => doc.createElement(tag)).toThrow(/nested browsing contexts/);
    expect(() => doc.createElementNS('http://www.w3.org/1999/xhtml', tag)).toThrow(
      /nested browsing contexts/,
    );
    expect(() => doc.createElementNS('http://www.w3.org/1999/xhtml', `h:${tag}`)).toThrow(
      /nested browsing contexts/,
    );
    expect(() => doc.implementation.createDocument('http://www.w3.org/1999/xhtml', tag)).toThrow(
      /nested browsing contexts/,
    );
  }
  // SVG namespace object/iframe is not an HTML browsing context; ordinary HTML elements still work.
  expect(doc.createElement('div').localName).toBe('div');
  expect(doc.createElementNS('http://www.w3.org/2000/svg', 'svg').localName).toBe('svg');

  // Hostile toString TOCTOU is closed by single string coercion.
  let calls = 0;
  const evilTag = {
    toString() {
      return ++calls === 1 ? 'div' : 'iframe';
    },
  };
  expect(doc.createElement(evilTag).localName).toBe('div');
  expect(calls).toBe(1);
});

test('realm lock blocks DOMParser frames/hints and every link rel resource-hint mutation path', () => {
  const { realm } = fakeDomRealm(false);
  const doc = realm.document as any;
  const parser = new (realm.DOMParser as any)();
  expect(() => parser.parseFromString('<iframe></iframe>', 'text/html')).toThrow(
    /nested browsing contexts/,
  );
  expect(() =>
    parser.parseFromString('<link rel="dns-prefetch" href="https://a.example">', 'text/html'),
  ).toThrow(/dns-prefetch/);
  expect(parser.parseFromString('<p>safe</p>', 'text/html')).toBeDefined();

  const link = doc.createElement('link');
  for (const rel of ['dns-prefetch', 'preconnect', 'prerender', 'PRECONNECT']) {
    expect(() => {
      link.rel = rel;
    }).toThrow(/dns-prefetch/);
    expect(() => link.setAttribute('rel', rel)).toThrow(/dns-prefetch/);
    expect(() => link.setAttributeNS(null, 'rel', rel)).toThrow(/dns-prefetch/);
    expect(() => link.relList.add(rel)).toThrow(/dns-prefetch/);
    expect(() => link.relList.toggle(rel)).toThrow(/dns-prefetch/);
    expect(() => link.relList.replace('icon', rel)).toThrow(/dns-prefetch/);
    expect(() => {
      link.relList.value = rel;
    }).toThrow(/dns-prefetch/);
    const attr = new (realm.Attr as any)('rel', rel, null);
    expect(() => link.setAttributeNode(attr)).toThrow(/dns-prefetch/);
    expect(() => link.setAttributeNodeNS(attr)).toThrow(/dns-prefetch/);
    const map = new (realm.NamedNodeMap as any)();
    expect(() => map.setNamedItem(attr)).toThrow(/dns-prefetch/);
    const liveAttr = new (realm.Attr as any)('rel', 'icon', link);
    expect(() => {
      liveAttr.value = rel;
    }).toThrow(/dns-prefetch/);
    expect(() => {
      liveAttr.nodeValue = rel;
    }).toThrow(/dns-prefetch/);
    expect(() => {
      liveAttr.textContent = rel;
    }).toThrow(/dns-prefetch/);
  }
  link.rel = 'stylesheet';
  expect(link.rel).toBe('stylesheet');
  link.relList.add('icon');
  expect(link.relList.value).toBe('icon');
});

test('realm lock guards fallback HTML sinks when Trusted Types is absent and installs Svelte-compatible Trusted Types when present', () => {
  const noTt = fakeDomRealm(false);
  const div = (noTt.realm.document as any).createElement('div');
  expect(() => {
    div.innerHTML = '<iframe></iframe>';
  }).toThrow(/nested browsing contexts/);
  expect(() => {
    div.outerHTML = '<object></object>';
  }).toThrow(/nested browsing contexts/);
  expect(() => div.insertAdjacentHTML('beforeend', '<link rel="preconnect">')).toThrow(
    /dns-prefetch/,
  );
  expect(() => div.setHTMLUnsafe('<iframe srcdoc="x"></iframe>')).toThrow(
    /nested browsing contexts/,
  );
  expect(() => (noTt.realm.Document as any).parseHTMLUnsafe('<embed>')).toThrow(
    /nested browsing contexts/,
  );
  expect(() => new (noTt.realm.Range as any)().createContextualFragment('<iframe></iframe>')).toThrow(
    /nested browsing contexts/,
  );
  expect(() => (noTt.realm.document as any).write('<ifr')).toThrow(/nested browsing contexts/);
  div.innerHTML = '<p>safe</p>';
  expect(div.innerHTML).toBe('<p>safe</p>');

  const withTt = fakeDomRealm(true);
  expect(withTt.policies.has('default')).toBe(true);
  const tt = withTt.realm.trustedTypes as any;
  expect(() => tt.createPolicy('default', { createHTML: (s: string) => s })).toThrow(/default/);
  // Svelte 5 stand-in policy returns strings, which default policy still validates at sinks.
  const svelte = tt.createPolicy('svelte-trusted-html', { createHTML: (s: string) => s });
  expect(svelte.createHTML('<p>ok</p>')).toBe('<p>ok</p>');
  const ttDiv = (withTt.realm.document as any).createElement('div');
  ttDiv.innerHTML = svelte.createHTML('<p>ok</p>');
  expect(ttDiv.innerHTML).toBe('<p>ok</p>');
  expect(() => {
    ttDiv.innerHTML = svelte.createHTML('<iframe></iframe>');
  }).toThrow(/nested browsing contexts/);
  expect(() => {
    ttDiv.innerHTML = svelte.createHTML('<link rel="dns-prefetch" href="https://a.example">');
  }).toThrow(/dns-prefetch/);
});
