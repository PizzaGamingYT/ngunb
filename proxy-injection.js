
/* GUST: Off-main-thread Web Worker host for libcurl.wasm (TLS, HTTP/2, brotli, WISP framing).
   Zero main-thread parse of the 2MB libcurl.js bundle; falls back to main thread if Workers are blocked. */
const libcurl = (function() {
  const rawSrc = window.__gustLibcurlSource || "";

  function bootMainThreadFallback() {
    const fn = new Function(rawSrc + "\nreturn libcurl;");
    const inst = fn();
    inst._workerMode = false;
    return inst;
  }

  if (typeof Worker !== "function" || !rawSrc) {
    return bootMainThreadFallback();
  }

  const _utf8Dec = new TextDecoder("utf-8");

  class GustHeaders {
    constructor(raw) {
      this._raw = Array.isArray(raw) ? raw : [];
      this._map = new Map();
      for (let i = 0; i < this._raw.length; i++) {
        const pair = this._raw[i];
        if (!pair) continue;
        const k = String(pair[0]).toLowerCase();
        const v = String(pair[1]);
        const prev = this._map.get(k);
        this._map.set(k, prev === undefined ? v : prev + ", " + v);
      }
    }
    get(name) {
      const v = this._map.get(String(name).toLowerCase());
      return v === undefined ? null : v;
    }
    has(name) {
      return this._map.has(String(name).toLowerCase());
    }
    forEach(cb, thisArg) {
      this._map.forEach((v, k) => cb.call(thisArg, v, k, this));
    }
    entries() { return this._map.entries(); }
    keys() { return this._map.keys(); }
    values() { return this._map.values(); }
    [Symbol.iterator]() { return this._map.entries(); }
    getSetCookie() {
      const out = [];
      for (let i = 0; i < this._raw.length; i++) {
        const pair = this._raw[i];
        if (pair && String(pair[0]).toLowerCase() === "set-cookie") out.push(String(pair[1]));
      }
      return out;
    }
  }

  const WORKER_RPC_SRC = `
;(function(){
  const sessions = new Map();
  const activeFetches = new Map();
  const activeReaders = new Map();
  const wsSockets = new Map();
  let wasmReady = false;
  let wasmPromise = null;

  self.__gustOnWispState = function(url, open, lastRx) {
    try { self.postMessage({ t: "wisp_st", url, open: !!open, last_rx: lastRx || Date.now() }); } catch (_) {}
  };

  function ensureWasm() {
    if (wasmReady) return Promise.resolve();
    if (!wasmPromise) {
      wasmPromise = Promise.resolve(libcurl.load_wasm()).then(() => {
        wasmReady = true;
        let ver = null;
        try { ver = libcurl.version; } catch (_) {}
        self.postMessage({ t: "ready", version: ver });
      }, (err) => {
        self.postMessage({ t: "abort", detail: String(err && err.message || err) });
        throw err;
      });
    }
    return wasmPromise;
  }

  // Kick off WASM instantiation immediately in parallel with main-thread boot
  ensureWasm().catch(() => {});

  self.onmessage = async function(ev) {
    const m = ev.data;
    if (!m || !m.t) return;
    switch (m.t) {
      case "init":
        ensureWasm().catch(() => {});
        break;
      case "set_ws":
        try { libcurl.set_websocket(m.url); } catch (_) {}
        break;
      case "set_transport":
        try { libcurl.transport = m.val; } catch (_) {}
        break;
      case "wisp_retire":
        try { libcurl.wisp && libcurl.wisp.retire && libcurl.wisp.retire(m.url); } catch (_) {}
        break;
      case "s_new": {
        await ensureWasm();
        const s = new libcurl.HTTPSession(m.options || {});
        sessions.set(m.sid, s);
        break;
      }
      case "s_conn": {
        const s = sessions.get(m.sid);
        if (s) {
          try { s.set_connections(m.a, m.b, m.c); } catch (_) {}
        }
        break;
      }
      case "s_close": {
        const s = sessions.get(m.sid);
        if (s) {
          sessions.delete(m.sid);
          try { s.close(); } catch (_) {}
        }
        break;
      }
      case "f_abort": {
        const ac = activeFetches.get(m.id);
        if (ac) {
          activeFetches.delete(m.id);
          try { ac.abort(); } catch (_) {}
        }
        const rd = activeReaders.get(m.id);
        if (rd) {
          activeReaders.delete(m.id);
          try { rd.cancel().catch(() => {}); } catch (_) {}
        }
        break;
      }
      case "fetch": {
        const id = m.id;
        const ac = new AbortController();
        activeFetches.set(id, ac);
        try {
          await ensureWasm();
          const s = sessions.get(m.sid);
          if (!s) throw new Error("HTTPSession closed");
          const params = {
            method: m.method || "GET",
            headers: m.headers || {},
            redirect: m.redirect || "follow",
            signal: ac.signal
          };
          if (m.body !== undefined && m.body !== null) {
            params.body = m.body;
          }
          if (m.proxy) params.proxy = m.proxy;
          if (m.referrer) params.referrer = m.referrer;
          if (m.credentials) params.credentials = m.credentials;

          const resp = await s.fetch(m.url, params);
          if (ac.signal.aborted) return;
          const raw_headers = resp.raw_headers || [];
          const status = resp.status;
          const statusText = resp.statusText || "";
          const ok = !!resp.ok;
          const finalUrl = resp.url || m.url;

          if (m.buffered) {
            const skipBody = status === 101 || status === 204 || status === 205 || status === 304 ||
              (params.redirect === "manual" && status >= 300 && status < 400);
            let buf;
            if (skipBody) {
              try { resp.body && resp.body.cancel && resp.body.cancel().catch(() => {}); } catch (_) {}
              buf = new ArrayBuffer(0);
            } else {
              buf = await resp.arrayBuffer();
            }
            if (ac.signal.aborted) return;
            self.postMessage({ t: "f_done", id, status, statusText, ok, url: finalUrl, raw_headers, buf }, [buf]);
          } else {
            self.postMessage({ t: "f_hdr", id, status, statusText, ok, url: finalUrl, raw_headers });
            const reader = resp.body && resp.body.getReader ? resp.body.getReader() : null;
            if (!reader) {
              self.postMessage({ t: "f_end", id });
              return;
            }
            activeReaders.set(id, reader);
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (ac.signal.aborted) break;
                if (done) break;
                if (value && value.byteLength) {
                  const ab = (value.byteOffset === 0 && value.byteLength === value.buffer.byteLength)
                    ? value.buffer
                    : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
                  self.postMessage({ t: "f_chunk", id, buf: ab }, [ab]);
                }
              }
              if (!ac.signal.aborted) self.postMessage({ t: "f_end", id });
            } finally {
              activeReaders.delete(id);
            }
          }
        } catch (err) {
          const isAbort = ac.signal.aborted || (err && err.name === "AbortError");
          self.postMessage({
            t: "f_err",
            id,
            name: isAbort ? "AbortError" : (err && err.name || "Error"),
            message: err && err.message ? err.message : String(err)
          });
        } finally {
          activeFetches.delete(id);
        }
        break;
      }
      case "ws_open": {
        try {
          await ensureWasm();
          const ws = new libcurl.WebSocket(m.url, m.protocols || [], m.options || {});
          ws.binaryType = "arraybuffer";
          wsSockets.set(m.wid, ws);
          ws.onopen = () => {
            self.postMessage({ t: "ws_open", wid: m.wid, protocol: ws.protocol || "" });
          };
          ws.onmessage = (e) => {
            const d = e.data;
            if (typeof d === "string") {
              self.postMessage({ t: "ws_msg", wid: m.wid, data: d });
            } else if (d instanceof ArrayBuffer) {
              self.postMessage({ t: "ws_msg", wid: m.wid, bin: 1, data: d }, [d]);
            } else if (ArrayBuffer.isView(d)) {
              const ab = (d.byteOffset === 0 && d.byteLength === d.buffer.byteLength)
                ? d.buffer : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
              self.postMessage({ t: "ws_msg", wid: m.wid, bin: 1, data: ab }, [ab]);
            }
          };
          ws.onerror = (e) => {
            wsSockets.delete(m.wid);
            self.postMessage({ t: "ws_err", wid: m.wid, code: (e && e.code) || 0, message: (e && e.message) || "" });
          };
          ws.onclose = (e) => {
            wsSockets.delete(m.wid);
            self.postMessage({ t: "ws_close", wid: m.wid, code: (e && e.code) || 1000, reason: (e && e.reason) || "", wasClean: !!(e && e.wasClean) });
          };
        } catch (err) {
          self.postMessage({ t: "ws_err", wid: m.wid, code: 0, message: String(err && err.message || err) });
        }
        break;
      }
      case "ws_send": {
        const ws = wsSockets.get(m.wid);
        if (ws) {
          try {
            ws.send(m.bin ? new Uint8Array(m.data) : m.data);
          } catch (_) {}
        }
        break;
      }
      case "ws_close": {
        const ws = wsSockets.get(m.wid);
        if (ws) {
          wsSockets.delete(m.wid);
          try { ws.close(); } catch (_) {}
        }
        break;
      }
    }
  };
})();
`;

  let worker = null;
  let workerUrl = null;
  let wasmReady = false;
  let versionDict = null;
  let websocketUrl = null;
  let transportMode = "wisp";
  let nextSid = 1;
  let nextFetchId = 1;
  let nextWsId = 1;
  let mainSession = null;
  const events = new EventTarget();
  const pendingFetches = new Map();
  const wsMap = new Map();
  const wispMirror = {};

  let resolveReady, rejectReady;
  const readyPromise = new Promise((rs, rj) => { resolveReady = rs; rejectReady = rj; });

  function makeError(name, message) {
    if (name === "AbortError") return new DOMException(message || "The operation was aborted.", "AbortError");
    if (name === "TypeError") return new TypeError(message || "Request failed");
    const e = new Error(message || "Request failed");
    if (name) e.name = name;
    return e;
  }

  function makeBufferedResponse(m) {
    const buf = m.buf || new ArrayBuffer(0);
    const headers = new GustHeaders(m.raw_headers);
    let _bodyStream = null;
    return {
      status: m.status,
      statusText: m.statusText || "",
      ok: !!m.ok,
      url: m.url || "",
      headers,
      raw_headers: m.raw_headers || [],
      arrayBuffer() { return Promise.resolve(buf); },
      text() { return Promise.resolve(_utf8Dec.decode(buf)); },
      json() { return Promise.resolve(JSON.parse(_utf8Dec.decode(buf))); },
      blob() { return Promise.resolve(new Blob([buf], { type: headers.get("content-type") || "" })); },
      get body() {
        if (!_bodyStream) {
          _bodyStream = new ReadableStream({
            start(ctrl) {
              if (buf.byteLength) ctrl.enqueue(new Uint8Array(buf));
              ctrl.close();
            }
          });
        }
        return _bodyStream;
      }
    };
  }

  function makeStreamingResponse(m, entry) {
    const headers = new GustHeaders(m.raw_headers);
    const stream = new ReadableStream({
      start(ctrl) { entry.streamCtrl = ctrl; },
      cancel() {
        entry.cancelled = true;
        try { worker.postMessage({ t: "f_abort", id: entry.id }); } catch (_) {}
        entry.cleanup();
      }
    });
    async function readAll() {
      const reader = stream.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) {
          chunks.push(value);
          total += value.byteLength;
        }
      }
      if (chunks.length === 1 && chunks[0].byteOffset === 0 && chunks[0].byteLength === chunks[0].buffer.byteLength) {
        return chunks[0].buffer;
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (let i = 0; i < chunks.length; i++) {
        out.set(chunks[i], off);
        off += chunks[i].byteLength;
      }
      return out.buffer;
    }
    return {
      status: m.status,
      statusText: m.statusText || "",
      ok: !!m.ok,
      url: m.url || "",
      headers,
      raw_headers: m.raw_headers || [],
      body: stream,
      arrayBuffer: readAll,
      async text() { return _utf8Dec.decode(await readAll()); },
      async json() { return JSON.parse(_utf8Dec.decode(await readAll())); },
      async blob() { return new Blob([await readAll()], { type: headers.get("content-type") || "" }); }
    };
  }

  function onWorkerMessage(ev) {
    const m = ev.data;
    if (!m || !m.t) return;
    switch (m.t) {
      case "ready": {
        wasmReady = true;
        versionDict = m.version || { lib: "0.7.5", wisp: "1.1.1" };
        if (!mainSession && websocketUrl) {
          mainSession = new WorkerHTTPSession();
          api.fetch = mainSession.fetch.bind(mainSession);
        }
        resolveReady();
        const loadEv = new Event("libcurl_load");
        events.dispatchEvent(loadEv);
        try { api.onload(); } catch (_) {}
        try { document.dispatchEvent(loadEv); } catch (_) {}
        break;
      }
      case "abort": {
        const err = new Error(m.detail || "libcurl worker aborted");
        rejectReady(err);
        const abortEv = new CustomEvent("libcurl_abort", { detail: m.detail });
        events.dispatchEvent(abortEv);
        try { document.dispatchEvent(abortEv); } catch (_) {}
        break;
      }
      case "wisp_st": {
        wispMirror[m.url] = {
          ws: { readyState: m.open ? 1 : 3 },
          open: !!m.open,
          last_rx: m.last_rx || Date.now()
        };
        break;
      }
      case "f_done": {
        const entry = pendingFetches.get(m.id);
        if (!entry) return;
        entry.cleanup();
        entry.resolve(makeBufferedResponse(m));
        break;
      }
      case "f_hdr": {
        const entry = pendingFetches.get(m.id);
        if (!entry) return;
        entry.headersReceived = true;
        entry.resolve(makeStreamingResponse(m, entry));
        break;
      }
      case "f_chunk": {
        const entry = pendingFetches.get(m.id);
        if (!entry || entry.cancelled || !entry.streamCtrl) return;
        try { entry.streamCtrl.enqueue(new Uint8Array(m.buf)); } catch (_) {}
        break;
      }
      case "f_end": {
        const entry = pendingFetches.get(m.id);
        if (!entry) return;
        if (entry.streamCtrl) {
          try { entry.streamCtrl.close(); } catch (_) {}
        }
        entry.cleanup();
        break;
      }
      case "f_err": {
        const entry = pendingFetches.get(m.id);
        if (!entry) return;
        const err = makeError(m.name, m.message);
        if (entry.headersReceived && entry.streamCtrl) {
          try { entry.streamCtrl.error(err); } catch (_) {}
        } else {
          entry.reject(err);
        }
        entry.cleanup();
        break;
      }
      case "ws_open": {
        const ws = wsMap.get(m.wid);
        if (!ws) return;
        ws.status = ws.OPEN;
        if (m.protocol) ws._protocol = m.protocol;
        const openEv = new Event("open");
        try { ws.onopen(openEv); } catch (_) {}
        ws.dispatchEvent(openEv);
        break;
      }
      case "ws_msg": {
        const ws = wsMap.get(m.wid);
        if (!ws) return;
        let data = m.data;
        if (m.bin) {
          data = ws.binaryType === "arraybuffer" ? m.data : new Blob([m.data]);
        }
        const msgEv = new MessageEvent("message", { data });
        try { ws.onmessage(msgEv); } catch (_) {}
        ws.dispatchEvent(msgEv);
        break;
      }
      case "ws_err": {
        const ws = wsMap.get(m.wid);
        if (!ws) return;
        ws.status = ws.CLOSED;
        wsMap.delete(m.wid);
        const errEv = new Event("error");
        errEv.code = m.code || 0;
        errEv.message = m.message || "";
        ws.dispatchEvent(errEv);
        try { ws.onerror(errEv); } catch (_) {}
        break;
      }
      case "ws_close": {
        const ws = wsMap.get(m.wid);
        if (!ws) return;
        ws.status = ws.CLOSED;
        wsMap.delete(m.wid);
        const closeEv = new CloseEvent("close", { code: m.code || 1000, reason: m.reason || "", wasClean: !!m.wasClean });
        ws.dispatchEvent(closeEv);
        try { ws.onclose(closeEv); } catch (_) {}
        break;
      }
    }
  }

  try {
    workerUrl = URL.createObjectURL(new Blob([rawSrc, "\n", WORKER_RPC_SRC], { type: "application/javascript" }));
    worker = new Worker(workerUrl);
    worker.onmessage = onWorkerMessage;
    worker.onerror = function(e) {
      if (!wasmReady) {
        const msg = (e && e.message) || "libcurl worker error";
        rejectReady(new Error(msg));
        const abortEv = new CustomEvent("libcurl_abort", { detail: msg });
        events.dispatchEvent(abortEv);
        try { document.dispatchEvent(abortEv); } catch (_) {}
      }
    };
  } catch (e) {
    if (workerUrl) try { URL.revokeObjectURL(workerUrl); } catch (_) {}
    return bootMainThreadFallback();
  }

  class WorkerHTTPSession {
    constructor(options = {}) {
      this.options = options;
      this.base_url = undefined;
      this.sid = nextSid++;
      this.session_ptr = this.sid;
      this.active_requests = 0;
      this.requests_list = [];
      this.event_loop = null;
      worker.postMessage({ t: "s_new", sid: this.sid, options });
    }
    set_connections(a, b, c = 0) {
      if (!this.session_ptr) return;
      worker.postMessage({ t: "s_conn", sid: this.sid, a, b, c });
    }
    close() {
      if (!this.session_ptr) return;
      this.session_ptr = 0;
      worker.postMessage({ t: "s_close", sid: this.sid });
    }
    async fetch(resource, params_old = {}) {
      if (!this.session_ptr) throw new Error("HTTPSession is closed");
      let url = resource;
      const headers = {};
      let method = params_old.method;
      let rawBody = params_old.body;

      if (resource instanceof Request) {
        url = resource.url;
        method = method || resource.method;
        resource.headers.forEach((v, k) => { headers[k] = v; });
        if (rawBody === undefined) {
          const rb = await resource.arrayBuffer();
          if (rb.byteLength) rawBody = rb;
        }
      } else if (url instanceof URL) {
        url = url.href;
      } else {
        url = this.base_url ? new URL(String(url), this.base_url).href : String(url);
      }

      if (params_old.headers) {
        if (params_old.headers instanceof Headers || typeof params_old.headers.forEach === "function") {
          params_old.headers.forEach((v, k) => { headers[k] = v; });
        } else {
          const hKeys = Object.keys(params_old.headers);
          for (let i = 0; i < hKeys.length; i++) {
            const k = hKeys[i];
            if (params_old.headers[k] !== undefined) headers[k] = String(params_old.headers[k]);
          }
        }
      }

      let bodyPayload = null;
      const transfer = [];
      let inferredCT = "";
      if (rawBody !== undefined && rawBody !== null) {
        if (typeof rawBody === "string") {
          bodyPayload = rawBody;
        } else if (rawBody instanceof ArrayBuffer) {
          const copy = rawBody.slice(0);
          bodyPayload = copy;
          transfer.push(copy);
        } else if (ArrayBuffer.isView(rawBody)) {
          const copy = rawBody.buffer.slice(rawBody.byteOffset, rawBody.byteOffset + rawBody.byteLength);
          bodyPayload = copy;
          transfer.push(copy);
        } else if (rawBody instanceof URLSearchParams) {
          bodyPayload = rawBody.toString();
          inferredCT = "application/x-www-form-urlencoded;charset=UTF-8";
        } else if (typeof Blob !== "undefined" && rawBody instanceof Blob) {
          const ab = await rawBody.arrayBuffer();
          bodyPayload = ab;
          transfer.push(ab);
          if (rawBody.type) inferredCT = rawBody.type;
        } else if (typeof FormData !== "undefined" && rawBody instanceof FormData) {
          const req = new Request("http://127.0.0.1/", { method: "POST", body: rawBody });
          const ab = await req.arrayBuffer();
          bodyPayload = ab;
          transfer.push(ab);
          inferredCT = req.headers.get("content-type") || "";
        } else {
          bodyPayload = String(rawBody);
        }
      }
      if (inferredCT) {
        let hasCT = false;
        for (const k of Object.keys(headers)) {
          if (k.toLowerCase() === "content-type") { hasCT = true; break; }
        }
        if (!hasCT) headers["Content-Type"] = inferredCT;
      }

      const signal = params_old.signal;
      if (signal && signal.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }

      const id = nextFetchId++;
      this.active_requests++;
      return new Promise((resolve, reject) => {
        let cleaned = false;
        const onAbort = () => {
          try { worker.postMessage({ t: "f_abort", id }); } catch (_) {}
          const err = new DOMException("The operation was aborted.", "AbortError");
          if (entry.headersReceived && entry.streamCtrl) {
            try { entry.streamCtrl.error(err); } catch (_) {}
          } else {
            reject(err);
          }
          entry.cleanup();
        };
        const entry = {
          id,
          resolve,
          reject,
          headersReceived: false,
          cancelled: false,
          streamCtrl: null,
          cleanup: () => {
            if (cleaned) return;
            cleaned = true;
            pendingFetches.delete(id);
            if (this.active_requests > 0) this.active_requests--;
            if (signal) signal.removeEventListener("abort", onAbort);
          }
        };
        pendingFetches.set(id, entry);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });

        worker.postMessage({
          t: "fetch",
          id,
          sid: this.sid,
          url,
          method: method || "GET",
          headers,
          body: bodyPayload,
          redirect: params_old.redirect || "follow",
          proxy: params_old.proxy || (this.options && this.options.proxy) || undefined,
          referrer: params_old.referrer,
          credentials: params_old.credentials,
          buffered: params_old.__gustBuffered === true
        }, transfer);
      });
    }
  }

  class WorkerWebSocket extends EventTarget {
    constructor(url, protocols = [], options = {}) {
      super();
      this.url = url;
      this.protocols = Array.isArray(protocols) ? protocols : (protocols ? [protocols] : []);
      this._protocol = this.protocols[0] || "";
      this.options = options;
      this.binaryType = "blob";
      this.onopen = () => {};
      this.onerror = () => {};
      this.onmessage = () => {};
      this.onclose = () => {};
      this.CONNECTING = 0;
      this.OPEN = 1;
      this.CLOSING = 2;
      this.CLOSED = 3;
      this.status = this.CONNECTING;
      this._wid = nextWsId++;
      wsMap.set(this._wid, this);
      worker.postMessage({ t: "ws_open", wid: this._wid, url, protocols: this.protocols, options });
    }
    send(data) {
      if (this.status === this.CONNECTING) throw new DOMException("websocket not ready yet");
      if (this.status === this.CLOSED) return;
      if (typeof data === "string") {
        worker.postMessage({ t: "ws_send", wid: this._wid, data });
      } else if (data instanceof ArrayBuffer) {
        const copy = data.slice(0);
        worker.postMessage({ t: "ws_send", wid: this._wid, bin: 1, data: copy }, [copy]);
      } else if (ArrayBuffer.isView(data)) {
        const copy = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
        worker.postMessage({ t: "ws_send", wid: this._wid, bin: 1, data: copy }, [copy]);
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        data.arrayBuffer().then(ab => {
          if (this.status === this.OPEN) {
            worker.postMessage({ t: "ws_send", wid: this._wid, bin: 1, data: ab }, [ab]);
          }
        }).catch(() => {});
      } else {
        worker.postMessage({ t: "ws_send", wid: this._wid, data: String(data) });
      }
    }
    close() {
      if (this.status === this.CLOSED || this.status === this.CLOSING) return;
      this.status = this.CLOSING;
      worker.postMessage({ t: "ws_close", wid: this._wid });
    }
    get readyState() { return this.status; }
    get bufferedAmount() { return 0; }
    get protocol() { return this._protocol; }
    get extensions() { return ""; }
  }

  const api = {
    _workerMode: true,
    set_websocket(url) {
      if (window.__gustBareOnly) return;
      websocketUrl = url;
      worker.postMessage({ t: "set_ws", url });
      if (!mainSession && wasmReady) {
        mainSession = new WorkerHTTPSession();
        api.fetch = mainSession.fetch.bind(mainSession);
      }
    },
    load_wasm() {
      if (wasmReady) return Promise.resolve();
      return readyPromise;
    },
    get_error_string(code) { return "libcurl error " + code; },
    wisp: {
      wisp_connections: wispMirror,
      state(url) {
        const c = wispMirror[url];
        return c ? { open: !!c.open, last_rx: c.last_rx || 0 } : null;
      },
      retire(url) {
        const had = !!wispMirror[url];
        delete wispMirror[url];
        worker.postMessage({ t: "wisp_retire", url });
        return had;
      }
    },
    get transport() { return transportMode; },
    set transport(v) { transportMode = v; worker.postMessage({ t: "set_transport", val: v }); },
    WebSocket: WorkerWebSocket,
    HTTPSession: WorkerHTTPSession,
    fetch(resource, params) {
      if (!mainSession) {
        if (!wasmReady) throw new Error("wasm not loaded yet, please call libcurl.load_wasm first");
        mainSession = new WorkerHTTPSession();
      }
      return mainSession.fetch(resource, params);
    },
    get version() { return versionDict; },
    get ready() { return wasmReady; },
    get websocket_url() { return websocketUrl; },
    onload() {},
    events
  };

  return api;
})();
window._libcurlReady = true;
