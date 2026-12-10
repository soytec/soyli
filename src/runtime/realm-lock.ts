/**
 * Injected napplet realm locks installed before any napplet script executes.
 *
 * Enforces NIP-5D §Identity (preventing child browsing context creation across
 * all DOM factories, HTML sinks, DOMParser, and XSLTProcessor) and §Security
 * Considerations (preventing `dns-prefetch`, `preconnect`, and `prerender`
 * `<link>` resource-hint channels across attribute APIs and HTML sinks).
 *
 * The exported installer function is serialized directly into `srcdoc`, so it
 * MUST remain completely self-contained with zero external closures or bundler
 * spread helpers.
 */

export const TRUSTED_TYPES_CSP = "require-trusted-types-for 'script'; trusted-types default";

type HtmlGuard = (input: string, sink: string) => string | null;
type ElementGuard = (element: Element) => string | null;

type LockWindow = Window & {
  trustedTypes?: {
    createPolicy: (
      name: string,
      rules: {
        createHTML: (input: string, ...rest: unknown[]) => string;
        createScript: (input: string) => string;
        createScriptURL: (input: string) => string;
      },
    ) => unknown;
  };
  Document?: { prototype: Document; parseHTMLUnsafe?: (html: string) => Document };
  DocumentFragment?: { prototype: DocumentFragment };
  HTMLTemplateElement?: { prototype: HTMLTemplateElement };
  DOMImplementation?: { prototype: DOMImplementation };
  DOMParser?: { prototype: DOMParser };
  HTMLLinkElement?: typeof HTMLLinkElement;
  DOMTokenList?: { prototype: DOMTokenList };
  Element?: { prototype: Element };
  ShadowRoot?: { prototype: ShadowRoot };
  Range?: { prototype: Range };
  NamedNodeMap?: { prototype: NamedNodeMap };
  Attr?: typeof Attr;
  Node?: { prototype: Node };
};

/**
 * Self-contained realm lock executed with the napplet's `globalThis`.
 * Must not reference any outer module bindings.
 */
export function installNappletRealmLock(win: LockWindow): void {
  if (!win || !win.document) return;

  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const FRAME_ELEMENTS = new Set([
    'iframe',
    'frame',
    'frameset',
    'object',
    'embed',
    'portal',
    'fencedframe',
  ]);
  const HINT_RELATIONS = new Set(['dns-prefetch', 'preconnect', 'prerender']);
  const FRAME_MSG = 'napplets may not create nested browsing contexts';
  const HINT_MSG = 'napplets may not add dns-prefetch, preconnect or prerender hints';

  // Capture intrinsics before untrusted napplet scripts can tamper with prototypes.
  const apply = Reflect.apply;
  const toText = String;
  const freeze = Object.freeze;
  const assign = Object.assign;
  const getDesc = Object.getOwnPropertyDescriptor;
  const defProp = Object.defineProperty;
  const getProto = Object.getPrototypeOf;
  const arrFrom = Array.from;
  const arrSlice = Array.prototype.slice;
  const setHas = Set.prototype.has;
  const weakSetHas = WeakSet.prototype.has;
  const weakSetAdd = WeakSet.prototype.add;
  const strLower = String.prototype.toLowerCase;
  const strSplit = String.prototype.split;
  const reTest = RegExp.prototype.test;
  const Rejection = TypeError;

  const docProto = win.Document?.prototype;
  const elementProto = win.Element?.prototype;
  const dfProto = win.DocumentFragment?.prototype;
  const origDocCreateElement = docProto?.createElement;
  const origDocQueryAll = docProto?.querySelectorAll;
  const origDfQueryAll = dfProto?.querySelectorAll;
  const origElGetAttr = elementProto?.getAttribute;
  const origElInnerHtmlSet = elementProto ? getDesc(elementProto, 'innerHTML')?.set : undefined;
  const origElLocalNameGet = elementProto ? getDesc(elementProto, 'localName')?.get : undefined;
  const origElNsGet = elementProto ? getDesc(elementProto, 'namespaceURI')?.get : undefined;
  const origElShadowGet = elementProto ? getDesc(elementProto, 'shadowRoot')?.get : undefined;
  const origTplContentGet = win.HTMLTemplateElement?.prototype
    ? getDesc(win.HTMLTemplateElement.prototype, 'content')?.get
    : undefined;

  const lower = (value: unknown): string => apply(strLower, toText(value ?? ''), []);
  const localNameOf = (qualified: unknown): string => {
    const parts = apply(strSplit, toText(qualified ?? ''), [':']) as string[];
    return lower(parts[parts.length - 1] ?? '');
  };
  const isFrameTag = (value: unknown): boolean => apply(setHas, FRAME_ELEMENTS, [lower(value)]);
  const hasHint = (value: unknown): boolean => {
    const tokens = apply(strSplit, lower(value), [/[\t\n\f\r ]+/]) as string[];
    for (let i = 0; i < tokens.length; i++) {
      if (apply(setHas, HINT_RELATIONS, [tokens[i]])) return true;
    }
    return false;
  };
  const elementLocalName = (element: Element): string =>
    lower(origElLocalNameGet ? apply(origElLocalNameGet, element, []) : element.localName);
  const elementNs = (element: Element): string | null =>
    origElNsGet ? (apply(origElNsGet, element, []) as string | null) : element.namespaceURI;
  const elementAttr = (element: Element, name: string): string | null =>
    origElGetAttr ? (apply(origElGetAttr, element, [name]) as string | null) : element.getAttribute(name);
  const queryAll = (root: ParentNode, selector: string): Element[] => {
    const fn =
      origDfQueryAll && root instanceof (win.DocumentFragment as unknown as typeof DocumentFragment)
        ? origDfQueryAll
        : origDocQueryAll && root instanceof (win.Document as unknown as typeof Document)
          ? origDocQueryAll
          : root.querySelectorAll;
    return arrFrom(apply(fn, root, [selector]) as ArrayLike<Element>);
  };

  const define = (object: object | undefined | null, name: string, descriptor: PropertyDescriptor) => {
    if (!object) return;
    try {
      defProp(object, name, assign({}, descriptor, { configurable: false, enumerable: false }));
    } catch {
      // Never turn hardening into a load-blocking failure on exotic host prototypes.
    }
  };
  const pin = (object: object | undefined | null, name: string, value: unknown) => {
    define(object, name, { value, writable: false });
  };
  const accessor = (object: object | undefined | null, name: string) =>
    object ? getDesc(object, name) : undefined;

  // 1. HTML string & parsed-element guards shared by Trusted Types, fallback sinks, and DOMParser.
  const FRAME_TAG_RE =
    /<\/?(?:[^\s/>:!?]+:)?(?:iframe|frame|frameset|object|embed|portal|fencedframe)(?=[\s/>]|$)/i;
  const FRAME_WRITE_PREFIX_RE = /<[\w:.-]*$/;
  const WRITE_SINK_RE = /write/i;
  const OPEN_TAG_TAIL_RE = /<[^>]*$/;
  const NS_LINK_RE = /<[^\s/>:!?]+:link(?=[\s/>]|$)/i;
  const FALLBACK_HINT_RE = /<link\b[^>]*(?:dns-prefetch|preconnect|prerender|&#?[a-z0-9]+;)/i;

  const guards: HtmlGuard[] = [];
  const elementGuards: ElementGuard[] = [];

  guards.push((input, sink) => {
    const blocked = apply(reTest, WRITE_SINK_RE, [sink])
      ? apply(reTest, FRAME_TAG_RE, [input]) || apply(reTest, FRAME_WRITE_PREFIX_RE, [input])
      : apply(reTest, FRAME_TAG_RE, [input]);
    return blocked ? FRAME_MSG : null;
  });
  elementGuards.push((element) =>
    elementNs(element) === HTML_NS && isFrameTag(elementLocalName(element)) ? FRAME_MSG : null,
  );

  const inert = win.document.implementation?.createHTMLDocument
    ? win.document.implementation.createHTMLDocument('')
    : null;
  guards.push((input, sink) => {
    if (apply(reTest, WRITE_SINK_RE, [sink]) && apply(reTest, OPEN_TAG_TAIL_RE, [input])) {
      return HINT_MSG;
    }
    // Namespace-prefixed <h:link> becomes an XHTML link under DOMParser XML modes.
    if (apply(reTest, NS_LINK_RE, [input])) return HINT_MSG;
    if (!inert || !origDocCreateElement || !origElInnerHtmlSet) {
      return apply(reTest, FALLBACK_HINT_RE, [input]) ? HINT_MSG : null;
    }
    const template = apply(origDocCreateElement, inert, ['template']) as HTMLTemplateElement;
    apply(origElInnerHtmlSet, template, [input]);
    const fragments: ParentNode[] = [
      (origTplContentGet ? apply(origTplContentGet, template, []) : template.content) as ParentNode,
    ];
    while (fragments.length) {
      const root = fragments.pop()!;
      const matches = queryAll(root, 'link, template');
      for (let i = 0; i < matches.length; i++) {
        const element = matches[i];
        if (elementLocalName(element) === 'template') {
          const content = origTplContentGet
            ? (apply(origTplContentGet, element, []) as ParentNode)
            : (element as HTMLTemplateElement).content;
          if (content) fragments.push(content);
        } else if (hasHint(elementAttr(element, 'rel'))) {
          return HINT_MSG;
        }
      }
    }
    return null;
  });
  elementGuards.push((element) =>
    elementNs(element) === HTML_NS &&
    elementLocalName(element) === 'link' &&
    hasHint(elementAttr(element, 'rel'))
      ? HINT_MSG
      : null,
  );

  let busy = false;
  const checkHtml = (input: unknown, sink: string): string => {
    const text = toText(input);
    if (busy) return text;
    busy = true;
    try {
      for (let i = 0; i < guards.length; i++) {
        const rejection = guards[i](text, sink);
        if (rejection) throw new Rejection(rejection);
      }
    } finally {
      busy = false;
    }
    return text;
  };

  // 2. Remove XSLTProcessor (can mint elements from XSL DOM bypassing factories & string sinks).
  pin(win, 'XSLTProcessor', undefined);

  // 3. Pin DOM element/document factories against frame elements.
  if (docProto) {
    if (typeof origDocCreateElement === 'function') {
      pin(docProto, 'createElement', function (this: Document, tagName: unknown) {
        const name = toText(tagName);
        if (isFrameTag(name)) throw new Rejection(FRAME_MSG);
        const args = apply(arrSlice, arguments, []) as unknown[];
        args[0] = name;
        return apply(origDocCreateElement, this, args);
      });
    }
    const origCreateElementNS = docProto.createElementNS;
    if (typeof origCreateElementNS === 'function') {
      pin(
        docProto,
        'createElementNS',
        function (this: Document, namespace: unknown, qualifiedName: unknown) {
          const ns = namespace === null || namespace === undefined ? null : toText(namespace);
          const qname = toText(qualifiedName);
          if (ns === HTML_NS && apply(setHas, FRAME_ELEMENTS, [localNameOf(qname)])) {
            throw new Rejection(FRAME_MSG);
          }
          const args = apply(arrSlice, arguments, []) as unknown[];
          args[0] = ns;
          args[1] = qname;
          return apply(origCreateElementNS, this, args);
        },
      );
    }
  }
  const domImplProto = win.DOMImplementation?.prototype;
  if (domImplProto && typeof domImplProto.createDocument === 'function') {
    const origCreateDocument = domImplProto.createDocument;
    pin(
      domImplProto,
      'createDocument',
      function (this: DOMImplementation, namespace: unknown, qualifiedName: unknown) {
        const ns = namespace === null || namespace === undefined ? null : toText(namespace);
        const qname = qualifiedName === null || qualifiedName === undefined ? '' : toText(qualifiedName);
        if (ns === HTML_NS && apply(setHas, FRAME_ELEMENTS, [localNameOf(qname)])) {
          throw new Rejection(FRAME_MSG);
        }
        const args = apply(arrSlice, arguments, []) as unknown[];
        args[0] = ns;
        args[1] = qname;
        return apply(origCreateDocument, this, args);
      },
    );
  }

  // 4. Pin DOMParser.prototype.parseFromString to inspect parsed trees (covers XML DTD entities).
  const parserProto = win.DOMParser?.prototype;
  if (parserProto && typeof parserProto.parseFromString === 'function') {
    const origParse = parserProto.parseFromString;
    const inspect = (root: ParentNode): string | null => {
      const elements = queryAll(root, '*');
      for (let i = 0; i < elements.length; i++) {
        const element = elements[i];
        for (let j = 0; j < elementGuards.length; j++) {
          const rejection = elementGuards[j](element);
          if (rejection) return rejection;
        }
        if (elementLocalName(element) === 'template') {
          const content = origTplContentGet
            ? (apply(origTplContentGet, element, []) as ParentNode | undefined)
            : (element as HTMLTemplateElement).content;
          if (content) {
            const rejection = inspect(content);
            if (rejection) return rejection;
          }
        }
        const shadow = origElShadowGet
          ? (apply(origElShadowGet, element, []) as ParentNode | null)
          : element.shadowRoot;
        if (shadow) {
          const rejection = inspect(shadow);
          if (rejection) return rejection;
        }
      }
      return null;
    };
    pin(parserProto, 'parseFromString', function (this: DOMParser) {
      const parsed = apply(origParse, this, arguments) as Document;
      const rejection = inspect(parsed);
      if (rejection) throw new Rejection(rejection);
      return parsed;
    });
  }

  // 5. Pin <link rel="..."> attribute/token-list paths against resource hints.
  const LinkElement = win.HTMLLinkElement;
  const isLink = (node: unknown): boolean => !!LinkElement && node instanceof LinkElement;
  const isRel = (name: unknown): boolean => localNameOf(name) === 'rel';
  const rejectHint = (): never => {
    throw new Rejection(HINT_MSG);
  };

  const linkProto = LinkElement?.prototype;
  const relDesc = accessor(linkProto, 'rel');
  if (relDesc?.set) {
    define(linkProto, 'rel', {
      get: relDesc.get,
      set(this: HTMLLinkElement, value: unknown) {
        if (hasHint(value)) rejectHint();
        apply(relDesc.set!, this, [value]);
      },
    });
  }

  const linkLists = new WeakSet<object>();
  const relListDesc = accessor(linkProto, 'relList');
  if (relListDesc?.get) {
    define(linkProto, 'relList', {
      get(this: HTMLLinkElement) {
        const list = apply(relListDesc.get!, this, []) as object;
        if (list && typeof list === 'object') apply(weakSetAdd, linkLists, [list]);
        return list;
      },
      set: relListDesc.set,
    });
  }

  const tokenProto = win.DOMTokenList?.prototype;
  const tokenMethods = ['add', 'toggle', 'replace'] as const;
  for (let i = 0; i < tokenMethods.length; i++) {
    const method = tokenMethods[i];
    const original = tokenProto?.[method] as ((...args: unknown[]) => unknown) | undefined;
    if (!tokenProto || typeof original !== 'function') continue;
    pin(tokenProto, method, function (this: DOMTokenList) {
      if (apply(weakSetHas, linkLists, [this])) {
        const tokens = apply(arrSlice, arguments, []) as unknown[];
        const start = method === 'replace' ? 1 : 0;
        const end = method === 'toggle' ? Math.min(1, tokens.length) : tokens.length;
        for (let k = start; k < end; k++) {
          if (hasHint(tokens[k])) rejectHint();
        }
      }
      return apply(original, this, arguments);
    });
  }
  const tokenValueDesc = accessor(tokenProto, 'value');
  if (tokenProto && tokenValueDesc?.set) {
    define(tokenProto, 'value', {
      get: tokenValueDesc.get,
      set(this: DOMTokenList, value: unknown) {
        if (apply(weakSetHas, linkLists, [this]) && hasHint(value)) rejectHint();
        apply(tokenValueDesc.set!, this, [value]);
      },
    });
  }

  const wrapMethod = (
    object: object | undefined,
    name: string,
    check: (self: unknown, args: IArguments) => boolean,
  ) => {
    const original = object
      ? ((object as Record<string, unknown>)[name] as ((...args: unknown[]) => unknown) | undefined)
      : undefined;
    if (!object || typeof original !== 'function') return;
    pin(object, name, function (this: unknown) {
      if (check(this, arguments)) rejectHint();
      return apply(original, this, arguments);
    });
  };
  wrapMethod(elementProto, 'setAttribute', (self, args) => isLink(self) && isRel(args[0]) && hasHint(args[1]));
  wrapMethod(elementProto, 'setAttributeNS', (self, args) => isLink(self) && isRel(args[1]) && hasHint(args[2]));
  const hintAttr = (attr: unknown): boolean => {
    const node = attr as Partial<Attr> | null;
    return !!node && isRel(node.localName ?? node.name) && hasHint(node.value);
  };
  wrapMethod(elementProto, 'setAttributeNode', (self, args) => isLink(self) && hintAttr(args[0]));
  wrapMethod(elementProto, 'setAttributeNodeNS', (self, args) => isLink(self) && hintAttr(args[0]));
  wrapMethod(win.NamedNodeMap?.prototype, 'setNamedItem', (_self, args) => hintAttr(args[0]));
  wrapMethod(win.NamedNodeMap?.prototype, 'setNamedItemNS', (_self, args) => hintAttr(args[0]));
  const AttrType = win.Attr;
  const guardsAttr = (self: unknown, value: unknown): boolean => {
    if (!AttrType || !(self instanceof AttrType)) return false;
    return isRel(self.localName) && hasHint(value) && (self.ownerElement === null || isLink(self.ownerElement));
  };
  const attrSetters: Array<[object | undefined, string]> = [
    [AttrType?.prototype, 'value'],
    [win.Node?.prototype, 'nodeValue'],
    [win.Node?.prototype, 'textContent'],
  ];
  for (let i = 0; i < attrSetters.length; i++) {
    const object = attrSetters[i][0];
    const name = attrSetters[i][1];
    const original = accessor(object, name);
    if (!original?.set) continue;
    define(object, name, {
      get: original.get,
      set(this: unknown, value: unknown) {
        if (guardsAttr(this, value)) rejectHint();
        apply(original.set!, this, [value]);
      },
    });
  }

  // 6. Always guard newer unsafe HTML entrypoints even on engines where Trusted Types coverage lags.
  const TrustedHtmlCtor = (win as unknown as { TrustedHTML?: new (...args: unknown[]) => unknown })
    .TrustedHTML;
  const isTrustedHtml = (value: unknown): boolean =>
    typeof TrustedHtmlCtor === 'function' && value instanceof TrustedHtmlCtor;
  const unsafeTargets: Array<object | undefined> = [elementProto, win.ShadowRoot?.prototype];
  for (let i = 0; i < unsafeTargets.length; i++) {
    const proto = unsafeTargets[i];
    const orig = proto && (proto as Record<string, unknown>).setHTMLUnsafe;
    if (proto && typeof orig === 'function') {
      pin(proto, 'setHTMLUnsafe', function (this: unknown, html: unknown) {
        const safe = checkHtml(html, 'setHTMLUnsafe');
        const args = apply(arrSlice, arguments, []) as unknown[];
        if (!isTrustedHtml(html)) args[0] = safe;
        return apply(orig as (...a: unknown[]) => unknown, this, args);
      });
    }
  }
  if (win.Document && typeof win.Document.parseHTMLUnsafe === 'function') {
    const origParseUnsafe = win.Document.parseHTMLUnsafe;
    pin(win.Document, 'parseHTMLUnsafe', function (this: unknown, html: unknown) {
      const safe = checkHtml(html, 'parseHTMLUnsafe');
      const args = apply(arrSlice, arguments, []) as unknown[];
      if (!isTrustedHtml(html)) args[0] = safe;
      return apply(origParseUnsafe, this, args);
    });
  }

  // 7. Guard HTML sinks via Trusted Types `default` policy (Chromium) OR pinned DOM sink wrappers (Firefox/WebKit).
  const tt = win.trustedTypes;
  if (tt && typeof tt.createPolicy === 'function') {
    try {
      tt.createPolicy('default', {
        createHTML: (input, ...rest) => checkHtml(input, rest.length >= 2 ? toText(rest[1]) : ''),
        createScript: (input) => toText(input),
        createScriptURL: (input) => toText(input),
      });
    } catch {
      // Fall through; pins & static scan still hold.
    }
    // Stand-in createPolicy so napplets like Svelte 5 can still call createPolicy('svelte-trusted-html')
    // under `trusted-types default`, while every string they return is still checked by `default` at sinks.
    const createPolicy = function createPolicy(
      name: unknown,
      rules?: Record<string, unknown> | null,
    ): unknown {
      const policyName = toText(name);
      if (policyName === 'default') {
        throw new Rejection('The Trusted Types policy "default" is already registered by the shell.');
      }
      const member = (key: string): ((input: unknown) => string) => {
        const callback = rules ? rules[key] : undefined;
        return function (input: unknown) {
          if (typeof callback !== 'function') {
            throw new Rejection(`Trusted Types policy "${policyName}" has no ${key} member.`);
          }
          const callArgs = apply(arrSlice, arguments, []) as unknown[];
          callArgs[0] = toText(input);
          const value = apply(callback as (...inner: unknown[]) => unknown, undefined, callArgs);
          return value === null || value === undefined ? '' : toText(value);
        };
      };
      return freeze({
        name: policyName,
        createHTML: member('createHTML'),
        createScript: member('createScript'),
        createScriptURL: member('createScriptURL'),
      });
    };
    const ttProto = getProto(tt) as object | null;
    if (ttProto) pin(ttProto, 'createPolicy', createPolicy);
    pin(tt, 'createPolicy', createPolicy);
  } else {
    // Fallback sink guards for engines without Trusted Types (e.g. Firefox/WebKit/jsdom).
    const htmlProps: Array<[object | undefined, string]> = [
      [elementProto, 'innerHTML'],
      [elementProto, 'outerHTML'],
      [win.ShadowRoot?.prototype, 'innerHTML'],
    ];
    for (let i = 0; i < htmlProps.length; i++) {
      const proto = htmlProps[i][0];
      const prop = htmlProps[i][1];
      const desc = accessor(proto, prop);
      if (!desc?.set) continue;
      define(proto, prop, {
        get: desc.get,
        set(this: unknown, value: unknown) {
          apply(desc.set!, this, [checkHtml(value, prop)]);
        },
      });
    }
    if (elementProto && typeof elementProto.insertAdjacentHTML === 'function') {
      const origInsert = elementProto.insertAdjacentHTML;
      pin(
        elementProto,
        'insertAdjacentHTML',
        function (this: Element, position: InsertPosition, text: unknown) {
          return apply(origInsert, this, [position, checkHtml(text, 'insertAdjacentHTML')]);
        },
      );
    }
    const rangeProto = win.Range?.prototype;
    if (rangeProto && typeof rangeProto.createContextualFragment === 'function') {
      const origFragment = rangeProto.createContextualFragment;
      pin(rangeProto, 'createContextualFragment', function (this: Range, html: unknown) {
        return apply(origFragment, this, [checkHtml(html, 'createContextualFragment')]);
      });
    }
    if (docProto) {
      const writeMethods = ['write', 'writeln'] as const;
      for (let i = 0; i < writeMethods.length; i++) {
        const method = writeMethods[i];
        const origWrite = docProto[method];
        if (typeof origWrite === 'function') {
          pin(docProto, method, function (this: Document) {
            const checked: string[] = [];
            for (let k = 0; k < arguments.length; k++) {
              checked.push(checkHtml(arguments[k], method));
            }
            return apply(origWrite, this, checked);
          });
        }
      }
    }
  }
}

/** Render the self-contained realm-lock invocation for inclusion in `srcdoc`. */
export function renderNappletRealmLock(): string {
  return `(${installNappletRealmLock.toString()})(globalThis);`;
}
