// A just-big-enough DOM for the render tests that exercise REAL page code which builds and
// reconciles elements (the turn timeline). Not a browser: it has the handful of members that code
// touches, and `innerHTML` is stored as a string whose textContent is the string with tags removed,
// so a test can tell WHICH renderer wrote a node by what the stub renderers wrapped it in.
// The file name starts with `_` and does not end in `.test.mjs`, so `node --test test/render/*.test.mjs`
// never runs it as a test.

class FakeEl {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.className = '';
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this._attrs = {};
    this._html = null;       // set by innerHTML
    this._text = '';         // set by textContent
    this.onclick = null;
    this.title = '';
    const el = this;
    this.classList = {
      _has() { return el.className.split(/\s+/).filter(Boolean); },
      contains(c) { return this._has().includes(c); },
      add(c) { if (!this.contains(c)) el.className = (el.className + ' ' + c).trim(); },
      remove(c) { el.className = this._has().filter(x => x !== c).join(' '); },
      toggle(c, force) {
        const want = force === undefined ? !this.contains(c) : !!force;
        if (want) this.add(c); else this.remove(c);
        return want;
      },
    };
  }
  get firstChild() { return this.children[0] || null; }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  setAttribute(k, v) { this._attrs[k] = String(v); }
  getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; }
  appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.children.push(c); return c; }
  insertBefore(c, ref) {
    if (!ref) return this.appendChild(c);
    if (c.parentNode) c.parentNode.removeChild(c);
    const i = this.children.indexOf(ref);
    c.parentNode = this;
    this.children.splice(i < 0 ? this.children.length : i, 0, c);
    return c;
  }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  set innerHTML(h) { this.children = []; this._text = ''; this._html = String(h); }
  get innerHTML() { return this._html !== null ? this._html : this.children.map(c => c.outerHTML || '').join(''); }
  get outerHTML() { return `<${this.tag}>${this.innerHTML}</${this.tag}>`; }
  set textContent(v) { this.children = []; this._html = null; this._text = String(v); }
  get textContent() {
    if (this._html !== null) return this._html.replace(/<[^>]*>/g, '');
    return this._text + this.children.map(c => c.textContent).join('');
  }
  _all() { const out = []; for (const c of this.children) { out.push(c, ...c._all()); } return out; }
  querySelectorAll(sel) {
    const cls = sel.replace(/^\./, '');
    return this._all().filter(e => e.classList.contains(cls));
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  cloneNode(deep) {
    const c = new FakeEl(this.tag);
    c.className = this.className; c._html = this._html; c._text = this._text; c._attrs = { ...this._attrs };
    c.dataset = { ...this.dataset };
    if (deep) for (const k of this.children) c.appendChild(k.cloneNode(true));
    return c;
  }
}

export function makeDocument() { return { createElement: tag => new FakeEl(tag) }; }
export function el(tag, cls) { const e = new FakeEl(tag); if (cls) e.className = cls; return e; }
// An assistant bubble: .mw > .msg
export function bubble() { const mw = el('div', 'mw assistant'); mw.appendChild(el('div', 'msg')); return mw; }
// Every element below `root` whose tag is NOT one the page itself creates (a quick XSS tripwire).
export function foreignTags(root, allowed = ['div', 'span', 'button']) {
  return root._all().map(e => e.tag).filter(t => !allowed.includes(t));
}
