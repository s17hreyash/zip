/* Shared helpers for M7 plain test screens. Always uses textContent (no raw HTML injection). */
(function () {
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') node.className = String(v);
        else if (k === 'text') node.textContent = String(v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function formatPaise(paise) {
    const n = Number(paise || 0);
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(Math.trunc(n));
    return sign + 'Rs ' + Math.floor(abs / 100) + '.' + String(abs % 100).padStart(2, '0');
  }

  function uuid() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  async function api(url, opts) {
    const options = Object.assign({ credentials: 'same-origin' }, opts || {});
    options.headers = Object.assign({}, options.headers || {});
    if (options.body !== undefined && typeof options.body !== 'string') {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch(url, options);
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = (json && json.error && (json.error.code + ': ' + json.error.message)) || ('HTTP ' + res.status);
      const err = new Error(msg);
      err.status = res.status;
      err.payload = json;
      throw err;
    }
    return json.data;
  }

  function showStatus(node, msg, kind) {
    node.className = kind || 'ok';
    node.textContent = msg;
  }

  window.ZipTest = { el, clear, formatPaise, uuid, api, showStatus };
})();
