/**
 * Host-side static HTML admission checks for NIP-5D §Identity (child browsing
 * contexts) and §Security Considerations (resource-hint exfiltration channels).
 *
 * Runs in the trusted shell realm AFTER verifying `sha256(bytes) === x` and
 * BEFORE building `srcdoc`. Never mutates the verified artifact bytes.
 */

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

const HTML_NS = 'http://www.w3.org/1999/xhtml';

type ParserHost = {
  DOMParser?: new () => { parseFromString: (input: string, type: string) => Document };
};

function relHasHint(value: string | null | undefined): boolean {
  if (!value) return false;
  return value
    .toLowerCase()
    .split(/[\t\n\f\r ]+/)
    .some((token) => HINT_RELATIONS.has(token));
}

function subtreeHasFrame(root: ParentNode): boolean {
  for (const element of Array.from(root.querySelectorAll('*'))) {
    const local = (element.localName || '').toLowerCase();
    if (element.namespaceURI === HTML_NS && FRAME_ELEMENTS.has(local)) return true;
    const template = element as HTMLTemplateElement;
    if (local === 'template' && template.content && subtreeHasFrame(template.content)) return true;
    if (element.shadowRoot && subtreeHasFrame(element.shadowRoot)) return true;
  }
  return false;
}

function subtreeHasResourceHint(root: ParentNode): boolean {
  for (const element of Array.from(root.querySelectorAll('*'))) {
    const local = (element.localName || '').toLowerCase();
    if (local === 'link' && relHasHint(element.getAttribute('rel'))) return true;
    const template = element as HTMLTemplateElement;
    if (local === 'template' && template.content && subtreeHasResourceHint(template.content)) {
      return true;
    }
    if (element.shadowRoot && subtreeHasResourceHint(element.shadowRoot)) return true;
  }
  return false;
}

/**
 * Strip HTML comments and rawtext element bodies (`script`, `style`, `textarea`,
 * `title`, `xmp`) for non-DOM lexical fallback scanning so string literals inside
 * script tags do not trigger false positives in non-browser runtimes.
 */
function stripNonMarkup(html: string): string {
  return html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .replace(/<(script|style|textarea|title|xmp)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '<$1></$1>');
}

const FRAME_TAG_RE = /<\/?(?:iframe|frame|frameset|object|embed|portal|fencedframe)(?=[\s/>]|$)/i;
const HINT_LINK_RE = /<link\b[^>]*(?:dns-prefetch|preconnect|prerender|&#?[a-z0-9]+;)/i;

/**
 * Report whether verified napplet HTML statically declares a child browsing
 * context element (`iframe`, `frame`, `frameset`, `object`, `embed`, `portal`,
 * `fencedframe`), including inside `<template>` or declarative shadow roots.
 */
export function nappletMarkupHasFrame(html: string): boolean {
  if (typeof html !== 'string') return false;
  const DOMParserCtor = (globalThis as ParserHost).DOMParser;
  if (DOMParserCtor) {
    try {
      return subtreeHasFrame(new DOMParserCtor().parseFromString(html, 'text/html'));
    } catch {
      // Fall through to conservative lexical scan.
    }
  }
  return FRAME_TAG_RE.test(stripNonMarkup(html));
}

/**
 * Report whether verified napplet HTML statically declares a `<link>` carrying
 * `dns-prefetch`, `preconnect`, or `prerender`, including inside `<template>`
 * or declarative shadow roots.
 */
export function nappletMarkupHasResourceHint(html: string): boolean {
  if (typeof html !== 'string') return false;
  const DOMParserCtor = (globalThis as ParserHost).DOMParser;
  if (DOMParserCtor) {
    try {
      return subtreeHasResourceHint(new DOMParserCtor().parseFromString(html, 'text/html'));
    } catch {
      // Fall through to conservative lexical scan.
    }
  }
  return HINT_LINK_RE.test(stripNonMarkup(html));
}

/** Throw before loading if verified napplet HTML declares a nested browsing context. */
export function assertNappletHasNoFrame(html: string): void {
  if (nappletMarkupHasFrame(html)) {
    throw new Error(
      'This napplet was refused before loading because its HTML declares a nested browsing context (iframe, frame, frameset, object, embed, portal, or fencedframe).',
    );
  }
}

/** Throw before loading if verified napplet HTML declares a disallowed resource-hint link. */
export function assertNappletHasNoResourceHint(html: string): void {
  if (nappletMarkupHasResourceHint(html)) {
    throw new Error(
      'This napplet was refused before loading because its HTML declares a disallowed resource-hint link (dns-prefetch, preconnect, or prerender).',
    );
  }
}
