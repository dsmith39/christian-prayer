/**
 * Runs the real frontend scripts in a Node vm with just enough of a browser to
 * render. It records every string written as HTML. It is not a browser: it
 * can't show parsing, layout, focus, or the Back button.
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "../..");

function fakeStorage(initial = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: (key) => items.delete(key),
    dump: () => JSON.stringify([...items]),
  };
}

function fakeElement(written) {
  let html = "";
  const element = {
    textContent: "",
    value: "",
    title: "",
    className: "",
    disabled: false,
    style: {},
    children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    set innerHTML(value) {
      html = String(value);
      written.push(html);
    },
    get innerHTML() {
      return html;
    },
    addEventListener() {},
    appendChild(child) {
      element.children.push(child);
      return child;
    },
    replaceChildren(...children) {
      element.children = children;
    },
    querySelector: () => fakeElement(written),
    querySelectorAll: () => [],
    setAttribute() {},
    remove() {},
    reset() {},
    focus() {},
    scrollIntoView() {},
  };
  return element;
}

/** A page with the given fetch and localStorage, and the named scripts loaded. */
function loadPage(scripts, { fetch, stored = {}, Notification } = {}) {
  const written = [];
  const elements = new Map();
  const context = {
    console,
    atob,
    localStorage: fakeStorage(stored),
    sessionStorage: fakeStorage(),
    fetch,
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    clearInterval() {},
    document: {
      activeElement: null,
      body: fakeElement(written),
      documentElement: fakeElement(written),
      createElement: () => fakeElement(written),
      getElementById: (id) => {
        if (!elements.has(id)) elements.set(id, fakeElement(written));
        return elements.get(id);
      },
      querySelector: () => fakeElement(written),
      querySelectorAll: () => [],
      addEventListener() {},
    },
  };
  context.window = context;
  context.location = { protocol: "http:", hostname: "example.test", href: "", replace() {} };
  context.addEventListener = () => {};
  context.APP_CONFIG = { API_BASE_URL: "http://api.example.test/api" };
  if (Notification) context.Notification = Notification;
  vm.createContext(context);
  for (const name of scripts) {
    vm.runInContext(fs.readFileSync(path.join(ROOT, name), "utf8"), context, { filename: name });
  }
  const run = (code) => vm.runInContext(code, context);
  return { context, run, written, element: context.document.getElementById };
}

/** Lets the promises a page started on load finish. */
const settle = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

module.exports = { loadPage, settle };
