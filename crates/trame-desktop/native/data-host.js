(() => {
  // Native I/O uses buffered bodies and Rust's loopback transport. Browser streams and cookies are unavailable.
  const own = (record, key) => Object.prototype.hasOwnProperty.call(record, key);
  const usv = value => String(value).replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g,
    match => match.length === 2 ? match : "\uFFFD");
  const isBufferSource = value => value instanceof ArrayBuffer || ArrayBuffer.isView(value);
  const bytesOf = value => {
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError("Expected an ArrayBuffer or an ArrayBuffer view");
  };
  const utf8Lead = [0, 0, 0xc0, 0xe0, 0xf0];

  class TextEncoder {
    get encoding() { return "utf-8"; }

    encode(input = "") {
      const value = String(input);
      const bytes = new Uint8Array(value.length * 3);
      return bytes.slice(0, this.encodeInto(value, bytes).written);
    }

    encodeInto(input, destination) {
      if (!(destination instanceof Uint8Array)) throw new TypeError("Expected a Uint8Array");
      let read = 0;
      let written = 0;
      for (const char of usv(input)) {
        const code = char.codePointAt(0);
        const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
        if (written + width > destination.length) break;
        const start = written;
        written += width;
        read += char.length;
        if (width === 1) {
          destination[start] = code;
          continue;
        }
        let remaining = code;
        for (let i = written - 1; i > start; i--) {
          destination[i] = 0x80 | (remaining & 0x3f);
          remaining >>= 6;
        }
        destination[start] = utf8Lead[width] | remaining;
      }
      return { read, written };
    }
  }

  class TextDecoder {
    #fatal;
    #ignoreBOM;
    #pending = new Uint8Array(0);
    #atStart = true;

    constructor(label = "utf-8", options = {}) {
      if (!["utf-8", "utf8", "unicode-1-1-utf-8", "unicode11utf8", "unicode20utf8", "x-unicode20utf8"]
        .includes(String(label).trim().toLowerCase())) throw new RangeError("Only UTF-8 is supported");
      this.#fatal = Boolean(options?.fatal);
      this.#ignoreBOM = Boolean(options?.ignoreBOM);
    }

    get encoding() { return "utf-8"; }
    get fatal() { return this.#fatal; }
    get ignoreBOM() { return this.#ignoreBOM; }

    decode(input = new Uint8Array(0), options = {}) {
      let bytes = bytesOf(input);
      if (this.#pending.length) {
        const combined = new Uint8Array(this.#pending.length + bytes.length);
        combined.set(this.#pending);
        combined.set(bytes, this.#pending.length);
        bytes = combined;
      }
      this.#pending = new Uint8Array(0);
      let result = "";
      const emit = code => {
        if (!(this.#atStart && !this.#ignoreBOM && code === 0xfeff)) result += String.fromCodePoint(code);
        this.#atStart = false;
      };
      const invalid = () => {
        if (this.#fatal) {
          this.#atStart = true;
          throw new TypeError("Invalid UTF-8");
        }
        emit(0xfffd);
      };
      for (let i = 0; i < bytes.length;) {
        const first = bytes[i++];
        if (first < 0x80) {
          emit(first);
          continue;
        }
        const start = i - 1;
        const width = first < 0xc2 || first > 0xf4 ? 0 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
        if (!width) {
          invalid();
          continue;
        }
        let code = first & (0x7f >> width);
        for (let consumed = 1; consumed < width; consumed++) {
          if (i === bytes.length) {
            if (options?.stream) this.#pending = bytes.slice(start);
            else invalid();
            break;
          }
          const next = bytes[i];
          const min = consumed === 1 && first === 0xe0 ? 0xa0 : consumed === 1 && first === 0xf0 ? 0x90 : 0x80;
          const max = consumed === 1 && first === 0xed ? 0x9f : consumed === 1 && first === 0xf4 ? 0x8f : 0xbf;
          if (next < min || next > max) {
            invalid();
            break;
          }
          i++;
          code = (code << 6) | (next & 0x3f);
          if (consumed === width - 1) emit(code);
        }
      }
      if (!options?.stream) this.#atStart = true;
      return result;
    }
  }

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const formDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  function formDecode(value) {
    const bytes = encoder.encode(value.replace(/\+/g, " "));
    let written = 0;
    const hex = code => code >= 48 && code <= 57 ? code - 48 : (code | 32) >= 97 && (code | 32) <= 102 ? (code | 32) - 87 : -1;
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i];
      if (byte === 37 && i + 2 < bytes.length) {
        const high = hex(bytes[i + 1]);
        const low = hex(bytes[i + 2]);
        if (high >= 0 && low >= 0) {
          bytes[written++] = high * 16 + low;
          i += 2;
          continue;
        }
      }
      bytes[written++] = byte;
    }
    return formDecoder.decode(bytes.subarray(0, written));
  }

  const formEncode = value => encodeURIComponent(value).replace(/%20/g, "+")
    .replace(/[!'()~]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());
  function pairsFrom(value, convert) {
    if (value[Symbol.iterator] == null) return Object.keys(value).map(key => [convert(key), convert(value[key])]);
    return Array.from(value, pair => {
      if (!pair || typeof pair !== "object" || pair[Symbol.iterator] == null) throw new TypeError("Expected a name-value pair");
      const entries = Array.from(pair, convert);
      if (entries.length !== 2) throw new TypeError("Expected a name-value pair");
      return entries;
    });
  }

  function formPairs(query) {
    return query.split("&").filter(Boolean).map(part => {
      const separator = part.indexOf("=");
      return separator === -1 ? [formDecode(part), ""]
        : [formDecode(part.slice(0, separator)), formDecode(part.slice(separator + 1))];
    });
  }

  const paramsRecords = new WeakMap();
  class URLSearchParams {
    constructor(init = "") {
      const pairs = init !== null && typeof init === "object" ? pairsFrom(init, usv)
        : formPairs(usv(init).replace(/^\?/, ""));
      paramsRecords.set(this, { pairs });
    }

    get size() { return paramsRecords.get(this).pairs.length; }

    append(name, value) {
      const record = paramsRecords.get(this);
      record.pairs.push([usv(name), usv(value)]);
      record.update?.(this.toString());
    }

    delete(name, value) {
      const record = paramsRecords.get(this);
      name = usv(name);
      if (value !== undefined) value = usv(value);
      record.pairs = record.pairs.filter(pair => pair[0] !== name || (value !== undefined && pair[1] !== value));
      record.update?.(this.toString());
    }

    get(name) {
      name = usv(name);
      return paramsRecords.get(this).pairs.find(pair => pair[0] === name)?.[1] ?? null;
    }
    getAll(name) {
      name = usv(name);
      return paramsRecords.get(this).pairs.filter(pair => pair[0] === name).map(pair => pair[1]);
    }
    has(name, value) { return value === undefined ? this.get(name) !== null : this.getAll(name).includes(usv(value)); }

    set(name, value) {
      const record = paramsRecords.get(this);
      name = usv(name);
      value = usv(value);
      const first = record.pairs.findIndex(pair => pair[0] === name);
      if (first === -1) record.pairs.push([name, value]);
      else {
        record.pairs[first][1] = value;
        record.pairs = record.pairs.filter((pair, i) => i === first || pair[0] !== name);
      }
      record.update?.(this.toString());
    }

    sort() {
      const record = paramsRecords.get(this);
      record.pairs.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
      record.update?.(this.toString());
    }

    *entries() {
      const record = paramsRecords.get(this);
      for (let i = 0; i < record.pairs.length; i++) yield [...record.pairs[i]];
    }
    *keys() { for (const [name] of this.entries()) yield name; }
    *values() { for (const [, value] of this.entries()) yield value; }
    [Symbol.iterator]() { return this.entries(); }
    forEach(callback, thisArg) {
      if (typeof callback !== "function") throw new TypeError("Expected a callback");
      for (const [name, value] of this.entries()) callback.call(thisArg, value, name, this);
    }
    toString() { return paramsRecords.get(this).pairs.map(([name, value]) => `${formEncode(name)}=${formEncode(value)}`).join("&"); }
  }

  function parseURL(input, base, set) {
    const result = __trameParseURL(JSON.stringify({ input: usv(input), base: base === undefined ? undefined : usv(base), set }));
    return result == null ? null : JSON.parse(result);
  }

  const urlRecords = new WeakMap();
  class URL {
    constructor(input, base) {
      const fields = parseURL(input, base);
      if (!fields) throw new TypeError("Invalid URL");
      const params = new URLSearchParams(fields.search);
      const record = { fields, params };
      urlRecords.set(this, record);
      paramsRecords.get(params).update = query => { record.fields = parseURL(record.fields.href, undefined, ["search", query]); };
    }

    static canParse(input, base) { return parseURL(input, base) !== null; }
    get origin() { return urlRecords.get(this).fields.origin; }
    get searchParams() { return urlRecords.get(this).params; }
    toString() { return this.href; }
    toJSON() { return this.href; }
  }

  for (const field of ["href", "protocol", "username", "password", "host", "hostname", "port", "pathname", "search", "hash"]) {
    Object.defineProperty(URL.prototype, field, {
      enumerable: true,
      configurable: true,
      get() { return urlRecords.get(this).fields[field]; },
      set(value) {
        const record = urlRecords.get(this);
        const fields = parseURL(record.fields.href, undefined, [field, usv(value)]);
        if (!fields) {
          if (field === "href") throw new TypeError("Invalid URL");
          return;
        }
        if (field === "href" || field === "search") {
          paramsRecords.get(record.params).pairs = formPairs(fields.search.slice(1));
        }
        record.fields = fields;
      },
    });
  }

  const httpToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
  const headerName = value => {
    const name = String(value);
    if (!httpToken.test(name)) throw new TypeError("Invalid HTTP header name");
    return name.toLowerCase();
  };
  const headerValue = value => {
    const text = String(value).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "");
    if (/[\r\n\0]|[^\u0000-\u00ff]/.test(text)) throw new TypeError("Invalid HTTP header value");
    return text;
  };
  const immutableHeaders = new WeakSet();
  class Headers {
    #fields = new Map();

    constructor(init) {
      if (init === undefined) return;
      if (init === null || typeof init !== "object") throw new TypeError("Invalid headers");
      for (const [name, value] of pairsFrom(init, String)) this.append(name, value);
    }

    #ensureMutable() {
      if (immutableHeaders.has(this)) throw new TypeError("Headers are immutable");
    }
    append(name, value) {
      this.#ensureMutable();
      name = headerName(name);
      value = headerValue(value);
      const prior = this.#fields.get(name);
      if (prior) prior.push(value);
      else this.#fields.set(name, [value]);
    }
    delete(name) { this.#ensureMutable(); this.#fields.delete(headerName(name)); }
    get(name) { return this.#fields.get(headerName(name))?.join(", ") ?? null; }
    getSetCookie() { return [...(this.#fields.get("set-cookie") ?? [])]; }
    has(name) { return this.#fields.has(headerName(name)); }
    set(name, value) { this.#ensureMutable(); this.#fields.set(headerName(name), [headerValue(value)]); }
    *entries() {
      for (const name of [...this.#fields.keys()].sort()) {
        if (name === "set-cookie") for (const value of this.getSetCookie()) yield [name, value];
        else yield [name, this.get(name)];
      }
    }
    *keys() { for (const [name] of this.entries()) yield name; }
    *values() { for (const [, value] of this.entries()) yield value; }
    [Symbol.iterator]() { return this.entries(); }
    forEach(callback, thisArg) {
      if (typeof callback !== "function") throw new TypeError("Expected a callback");
      for (const [name, value] of this.entries()) callback.call(thisArg, value, name, this);
    }
  }

  class DOMException extends Error {
    constructor(message = "", name = "Error") {
      super(String(message));
      this.name = String(name);
    }
  }

  class Event {
    #type;
    #cancelable;
    #defaultPrevented = false;
    #target = null;
    #currentTarget = null;
    #immediate = false;
    static {
      this.attach = (event, target) => {
        event.#target = target;
        event.#currentTarget = target;
        event.#immediate = false;
      };
      this.detach = event => { event.#currentTarget = null; };
      this.stopRequested = event => event.#immediate;
    }
    constructor(type, options = {}) {
      this.#type = String(type);
      this.#cancelable = Boolean(options?.cancelable);
    }
    get type() { return this.#type; }
    get target() { return this.#target; }
    get currentTarget() { return this.#currentTarget; }
    get cancelable() { return this.#cancelable; }
    get defaultPrevented() { return this.#defaultPrevented; }
    preventDefault() { if (this.#cancelable) this.#defaultPrevented = true; }
    stopPropagation() {}
    stopImmediatePropagation() { this.#immediate = true; }
  }

  class EventTarget {
    #listeners = new Map();

    addEventListener(type, callback, options) {
      if (typeof callback !== "function" && (typeof callback !== "object" || !callback)) return;
      type = String(type);
      let listeners = this.#listeners.get(type);
      if (!listeners) this.#listeners.set(type, listeners = new Map());
      if (!listeners.has(callback)) listeners.set(callback, Boolean(options?.once));
    }
    removeEventListener(type, callback) { this.#listeners.get(String(type))?.delete(callback); }
    dispatchEvent(event) {
      if (!(event instanceof Event)) throw new TypeError("Expected an Event");
      if (event.currentTarget) throw new DOMException("The event is already being dispatched", "InvalidStateError");
      Event.attach(event, this);
      const invoke = (callback, context) => {
        try { callback.call(context, event); } catch (error) { globalThis.console?.error(error); }
      };
      try {
        const listeners = this.#listeners.get(event.type);
        const property = this[`on${event.type}`];
        if (typeof property === "function") invoke(property, this);
        if (listeners) {
          for (const [callback, once] of [...listeners]) {
            if (Event.stopRequested(event)) break;
            if (!listeners.has(callback)) continue;
            if (once) listeners.delete(callback);
            if (typeof callback === "function") invoke(callback, this);
            else if (typeof callback.handleEvent === "function") invoke(callback.handleEvent, callback);
          }
        }
      } finally {
        Event.detach(event);
      }
      return !event.defaultPrevented;
    }
  }

  let abortSignal;
  const abortAlgorithms = new WeakMap();
  class AbortSignal extends EventTarget {
    #aborted = false;
    #reason;
    onabort = null;

    static {
      abortSignal = (signal, reason = new DOMException("The operation was aborted", "AbortError")) => {
        if (signal.#aborted) return;
        signal.#aborted = true;
        signal.#reason = reason;
        for (const abort of abortAlgorithms.get(signal)) abort();
        signal.dispatchEvent(new Event("abort"));
      };
    }
    constructor() {
      super();
      abortAlgorithms.set(this, new Set());
    }
    get aborted() { return this.#aborted; }
    get reason() { return this.#reason; }
    throwIfAborted() { if (this.#aborted) throw this.#reason; }
    static abort(reason) {
      const controller = new AbortController();
      controller.abort(reason);
      return controller.signal;
    }
  }

  class AbortController {
    #signal = new AbortSignal();
    get signal() { return this.#signal; }
    abort(reason) { abortSignal(this.#signal, reason); }
  }

  const blobs = new WeakMap();
  class Blob {
    #type;
    constructor(parts = [], options = {}) {
      const chunks = Array.from(parts, part => part instanceof Blob ? blobs.get(part)
        : isBufferSource(part) ? bytesOf(part) : encoder.encode(part));
      const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      blobs.set(this, bytes);
      const type = String(options?.type ?? "");
      this.#type = /[^\x20-\x7e]/.test(type) ? "" : type.toLowerCase();
    }
    get size() { return blobs.get(this).length; }
    get type() { return this.#type; }
    async arrayBuffer() { return blobs.get(this).slice().buffer; }
    async text() { return decoder.decode(blobs.get(this)); }
  }

  function extractBody(body, headers) {
    if (body == null) return null;
    if (isBufferSource(body)) return bytesOf(body).slice();
    if (body instanceof Blob) {
      if (body.type && !headers.has("content-type")) headers.set("content-type", body.type);
      return blobs.get(body);
    }
    const type = body instanceof URLSearchParams ? "application/x-www-form-urlencoded;charset=UTF-8" : "text/plain;charset=UTF-8";
    if (!headers.has("content-type")) headers.set("content-type", type);
    return encoder.encode(String(body));
  }

  const responseInit = Symbol();
  const nullBodyStatus = status => status === 204 || status === 205 || status === 304;
  class Response {
    #bytes;
    // a host body that is UTF-8 text, until something asks for its bytes
    #text;
    #bodyUsed = false;
    #status;
    #statusText;
    #headers;
    #url;

    constructor(body = null, init = {}, fromHost) {
      this.#status = Number(init?.status ?? 200);
      if (!Number.isInteger(this.#status) || this.#status < 200 || this.#status > 599) throw new RangeError("Invalid HTTP status");
      this.#statusText = String(init?.statusText ?? "");
      if (/[\r\n]/.test(this.#statusText)) throw new TypeError("Invalid HTTP status text");
      this.#headers = new Headers(init?.headers);
      this.#url = "";
      if (fromHost === responseInit) {
        if (typeof body === "string") this.#text = body;
        else this.#bytes = body;
        this.#url = init.url;
        immutableHeaders.add(this.#headers);
      } else {
        this.#bytes = extractBody(body, this.#headers);
        if (nullBodyStatus(this.#status) && this.#bytes) throw new TypeError("This status does not allow a body");
      }
    }

    get ok() { return this.#status >= 200 && this.#status < 300; }
    get status() { return this.#status; }
    get statusText() { return this.#statusText; }
    get headers() { return this.#headers; }
    get url() { return this.#url; }
    get redirected() { return false; }
    get type() { return this.#url ? "basic" : "default"; }
    get bodyUsed() { return this.#bodyUsed; }

    #consume() {
      if (this.#bodyUsed) throw new TypeError("Response body has already been consumed");
      if (this.#text !== undefined) {
        this.#bodyUsed = true;
        return encoder.encode(this.#text);
      }
      if (this.#bytes === null) return new Uint8Array(0);
      this.#bodyUsed = true;
      return this.#bytes;
    }
    async arrayBuffer() { return this.#consume().slice().buffer; }
    async bytes() { return this.#consume().slice(); }
    async blob() { return new Blob([this.#consume()], { type: this.#headers.get("content-type") ?? "" }); }
    async text() {
      if (this.#text === undefined) return decoder.decode(this.#consume());
      if (this.#bodyUsed) throw new TypeError("Response body has already been consumed");
      this.#bodyUsed = true;
      // the BOM TextDecoder would drop
      return this.#text.charCodeAt(0) === 0xfeff ? this.#text.slice(1) : this.#text;
    }
    async json() { return JSON.parse(await this.text()); }
    clone() {
      if (this.#bodyUsed) throw new TypeError("Response body has already been consumed");
      const init = { status: this.#status, statusText: this.#statusText, headers: this.#headers, url: this.#url };
      return new Response(this.#text ?? this.#bytes, init, this.#url ? responseInit : undefined);
    }
  }

  let nextId = 0;
  const pending = new Map();
  const send = command => __trameIo(JSON.stringify(command));
  function resourceURL(input, protocols) {
    const url = new URL(input, globalThis.__trameBaseURL || undefined);
    if (!protocols.includes(url.protocol) || url.username || url.password) throw new TypeError("Invalid resource URL");
    return url;
  }

  async function fetch(input, init = {}) {
    if (arguments.length === 0) throw new TypeError("fetch requires a URL");
    const signal = init?.signal;
    if (signal != null && !(signal instanceof AbortSignal)) throw new TypeError("Invalid AbortSignal");
    signal?.throwIfAborted();
    const url = resourceURL(input, ["http:", "https:"]);
    url.hash = "";
    let method = String(init?.method ?? "GET");
    if (!httpToken.test(method) || /^(CONNECT|TRACE|TRACK)$/i.test(method)) throw new TypeError("Invalid HTTP method");
    if (/^(DELETE|GET|HEAD|OPTIONS|POST|PUT)$/i.test(method)) method = method.toUpperCase();
    const headers = new Headers(init?.headers);
    if ((method === "GET" || method === "HEAD") && init?.body != null) throw new TypeError(`${method} does not allow a body`);
    const body = extractBody(init?.body, headers);
    return new Promise((resolve, reject) => {
      const id = ++nextId;
      const algorithms = abortAlgorithms.get(signal);
      const cleanup = () => {
        pending.delete(id);
        algorithms?.delete(abort);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
        try { send({ op: "abortFetch", id }); } catch (error) { globalThis.console?.error(error); }
      };
      pending.set(id, event => {
        cleanup();
        try {
          if (event.type === "fetchError") throw new TypeError(event.message || "Network request failed");
          const body = method === "HEAD" || nullBodyStatus(event.status) ? null
            : event.text ?? Uint8Array.from(event.bytes);
          resolve(new Response(body, event, responseInit));
        } catch (error) {
          reject(error);
        }
      });
      if (signal?.aborted) {
        cleanup();
        reject(signal.reason);
        return;
      }
      algorithms?.add(abort);
      try {
        send({ op: "fetch", id, url: url.href, method, headers: [...headers], body: body === null ? undefined : [...body] });
      } catch (error) {
        cleanup();
        reject(new TypeError(error.message));
      }
    });
  }

  class MessageEvent extends Event {
    constructor(type, fields = {}) {
      super(type);
      this.data = fields.data ?? null;
      this.origin = fields.origin ?? "";
      this.lastEventId = fields.lastEventId ?? "";
    }
  }

  class CloseEvent extends Event {
    constructor(type, fields = {}) {
      super(type);
      this.code = fields.code ?? 0;
      this.reason = fields.reason ?? "";
      this.wasClean = fields.wasClean ?? false;
    }
  }

  class WebSocket extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    #id;
    #url;
    #state = WebSocket.CONNECTING;
    #protocol = "";
    #binaryType = "blob";
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;

    constructor(input, protocols = []) {
      super();
      const url = resourceURL(input, ["http:", "https:", "ws:", "wss:"]);
      if (url.href.includes("#")) throw new DOMException("WebSocket URLs cannot contain a fragment", "SyntaxError");
      if (url.protocol === "http:") url.protocol = "ws:";
      if (url.protocol === "https:") url.protocol = "wss:";
      protocols = typeof protocols === "string" ? [protocols] : Array.from(protocols, String);
      if (protocols.some(value => !httpToken.test(value)) || new Set(protocols).size !== protocols.length) {
        throw new DOMException("Invalid WebSocket subprotocols", "SyntaxError");
      }
      this.#id = ++nextId;
      this.#url = url.href;
      pending.set(this.#id, event => {
        switch (event.type) {
          case "wsOpen":
            if (this.#state !== WebSocket.CONNECTING) break;
            this.#state = WebSocket.OPEN;
            this.#protocol = event.protocol ?? "";
            this.dispatchEvent(new Event("open"));
            break;
          case "wsMessage": {
            if (this.#state !== WebSocket.OPEN) break;
            let data = event.text;
            if (event.bytes !== undefined) {
              const buffer = Uint8Array.from(event.bytes).buffer;
              data = this.#binaryType === "arraybuffer" ? buffer : new Blob([buffer]);
            }
            this.dispatchEvent(new MessageEvent("message", { data, origin: url.origin }));
            break;
          }
          case "wsError":
            this.dispatchEvent(new Event("error"));
            break;
          case "wsClose":
            pending.delete(this.#id);
            this.#state = WebSocket.CLOSED;
            this.dispatchEvent(new CloseEvent("close", event));
            break;
        }
      });
      try { send({ op: "wsOpen", id: this.#id, url: url.href, protocols }); }
      catch (error) { pending.delete(this.#id); throw error; }
    }

    get url() { return this.#url; }
    get readyState() { return this.#state; }
    get protocol() { return this.#protocol; }
    get binaryType() { return this.#binaryType; }
    set binaryType(value) { if (["blob", "arraybuffer"].includes(value)) this.#binaryType = value; }
    get extensions() { return ""; }

    send(data) {
      if (this.#state === WebSocket.CONNECTING) throw new DOMException("WebSocket is connecting", "InvalidStateError");
      if (this.#state !== WebSocket.OPEN) return;
      if (data instanceof Blob) send({ op: "wsSend", id: this.#id, bytes: [...blobs.get(data)] });
      else if (isBufferSource(data)) send({ op: "wsSend", id: this.#id, bytes: [...bytesOf(data)] });
      else send({ op: "wsSend", id: this.#id, text: usv(data) });
    }

    close(code, reason) {
      if (code !== undefined) {
        code = Number(code);
        if (!Number.isInteger(code) || (code !== 1000 && (code < 3000 || code > 4999))) {
          throw new DOMException("Invalid WebSocket close code", "InvalidAccessError");
        }
      }
      if (reason !== undefined) {
        reason = usv(reason);
        if (encoder.encode(reason).length > 123) throw new DOMException("WebSocket close reason exceeds 123 bytes", "SyntaxError");
      }
      if (this.#state >= WebSocket.CLOSING) return;
      this.#state = WebSocket.CLOSING;
      send({ op: "wsClose", id: this.#id, code, reason });
    }
  }

  class EventSource extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;

    #id;
    #url;
    #withCredentials;
    #state = EventSource.CONNECTING;
    onopen = null;
    onmessage = null;
    onerror = null;

    constructor(input, options = {}) {
      super();
      const url = resourceURL(input, ["http:", "https:"]);
      this.#id = ++nextId;
      this.#url = url.href;
      this.#withCredentials = Boolean(options?.withCredentials);
      url.hash = "";
      pending.set(this.#id, event => {
        switch (event.type) {
          case "sseOpen":
            this.#state = EventSource.OPEN;
            this.dispatchEvent(new Event("open"));
            break;
          case "sseMessage":
            this.dispatchEvent(new MessageEvent(event.event || "message", {
              data: event.data, origin: url.origin, lastEventId: event.lastEventId,
            }));
            break;
          case "sseError":
            if (event.closed) pending.delete(this.#id);
            this.#state = event.closed ? EventSource.CLOSED : EventSource.CONNECTING;
            this.dispatchEvent(new Event("error"));
            break;
        }
      });
      try { send({ op: "sseOpen", id: this.#id, url: url.href, withCredentials: this.#withCredentials }); }
      catch (error) { pending.delete(this.#id); throw error; }
    }

    get url() { return this.#url; }
    get withCredentials() { return this.#withCredentials; }
    get readyState() { return this.#state; }
    close() {
      if (this.#state === EventSource.CLOSED) return;
      this.#state = EventSource.CLOSED;
      pending.delete(this.#id);
      send({ op: "sseClose", id: this.#id });
    }
  }

  for (const Constructor of [WebSocket, EventSource]) {
    for (const constant of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].filter(key => own(Constructor, key))) {
      Object.defineProperty(Constructor, constant, { value: Constructor[constant], writable: false });
      Object.defineProperty(Constructor.prototype, constant, { value: Constructor[constant] });
    }
  }

  globalThis.__trameIoEvent = payload => {
    const event = JSON.parse(payload);
    pending.get(event.id)?.(event);
  };
  Object.assign(globalThis, {
    fetch, Headers, Response, Blob, Event, EventTarget, MessageEvent, CloseEvent, DOMException,
    AbortController, AbortSignal, WebSocket, EventSource, URL, URLSearchParams, TextEncoder, TextDecoder,
  });

  // The pinned Hermes build lacks Intl; format the app's date fields in local time and English.
  if (typeof globalThis.Intl === "undefined") {
    const months = "January February March April May June July August September October November December".split(" ");
    const weekdays = "Sunday Monday Tuesday Wednesday Thursday Friday Saturday".split(" ");
    const short = (value, width) => width === "short" ? value.slice(0, 3) : width === "narrow" ? value[0] : value;
    const digits = (value, width) => String(value).padStart(width === "2-digit" ? 2 : 1, "0");
    const dateParts = { year: "numeric", month: "numeric", day: "numeric" };
    const timeParts = { hour: "numeric", minute: "2-digit", second: "2-digit" };
    const hasFields = options => Object.keys(options).some(key => own(dateParts, key) || own(timeParts, key) || key === "weekday");
    class DateTimeFormat {
      #options;
      constructor(_locale, options = {}) { this.#options = hasFields(options) ? options : { ...options, ...dateParts }; }
      format(input = Date.now()) {
        const date = new Date(input);
        if (!Number.isFinite(date.valueOf())) throw new RangeError("Invalid date");
        const { weekday, year, month, day, hour, minute, second, hourCycle, hour12 } = this.#options;
        const fullMonth = month && ["short", "long", "narrow"].includes(month);
        const yearText = year ? digits(year === "2-digit" ? date.getFullYear() % 100 : date.getFullYear(), year) : "";
        const monthText = fullMonth ? short(months[date.getMonth()], month) : month ? digits(date.getMonth() + 1, month) : "";
        const dayText = day ? digits(date.getDate(), day) : "";
        let dateText = fullMonth ? [monthText, dayText].filter(Boolean).join(" ") : [monthText, dayText, yearText].filter(Boolean).join("/");
        if (fullMonth && year) dateText += `${day ? "," : ""} ${yearText}`;
        if (weekday) dateText = [short(weekdays[date.getDay()], weekday), dateText].filter(Boolean).join(", ");
        const hours = date.getHours();
        const twelveHour = hour12 ?? (hourCycle !== "h23" && hourCycle !== "h24");
        const hourNumber = twelveHour ? (hours % 12 || 12) : hourCycle === "h24" ? (hours || 24) : hours;
        let time = [hour && digits(hourNumber, hour), minute && digits(date.getMinutes(), minute), second && digits(date.getSeconds(), second)]
          .filter(Boolean).join(":");
        if (hour && twelveHour) time += hours < 12 ? " AM" : " PM";
        return [dateText, time].filter(Boolean).join(", ");
      }
    }
    class NumberFormat {
      #options;
      constructor(_locale, options = {}) { this.#options = options; }
      format(input) {
        const value = Number(input);
        if (!Number.isFinite(value)) return Number.isNaN(value) ? "NaN" : value < 0 ? "-∞" : "∞";
        const compact = this.#options.notation === "compact";
        const max = this.#options.maximumFractionDigits ?? (compact ? 1 : 3);
        const min = this.#options.minimumFractionDigits ?? 0;
        let suffix = "";
        let amount = Math.abs(value);
        if (compact && amount >= 1000) {
          const units = ["", "K", "M", "B", "T"];
          let scale = 0;
          while (scale < units.length - 1 && Number(amount.toFixed(max)) >= 1000) { amount /= 1000; scale++; }
          suffix = units[scale];
        }
        const [integer, fraction = ""] = amount.toFixed(max).split(".");
        const grouped = this.#options.useGrouping === false ? integer : integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
        const decimal = fraction.replace(/0+$/, "").padEnd(min, "0");
        return `${value < 0 || Object.is(value, -0) ? "-" : ""}${grouped}${decimal ? "." + decimal : ""}${suffix}`;
      }
    }
    globalThis.Intl = { DateTimeFormat, NumberFormat };
    Number.prototype.toLocaleString = function (locale, options) { return new NumberFormat(locale, options).format(this); };
    function localeDate(date, locale, options, defaults) {
      if (!Number.isFinite(date.valueOf())) return "Invalid Date";
      return new DateTimeFormat(locale, hasFields(options) ? options : { ...options, ...defaults }).format(date);
    }
    Date.prototype.toLocaleDateString = function (locale, options = {}) { return localeDate(this, locale, options, dateParts); };
    Date.prototype.toLocaleTimeString = function (locale, options = {}) { return localeDate(this, locale, options, timeParts); };
    Date.prototype.toLocaleString = function (locale, options = {}) { return localeDate(this, locale, options, { ...dateParts, ...timeParts }); };
  }
})();

if (typeof globalThis.__trameSavePreferences === "function") {
  let values = Object.create(null);
  try {
    Object.assign(values, JSON.parse(globalThis.__tramePreferences));
  } catch (error) {
    console.warn("Could not load workspace preferences", error);
  }
  const save = (next) => {
    globalThis.__trameSavePreferences(JSON.stringify(next));
    values = next;
  };
  globalThis.localStorage = {
    get length() { return Object.keys(values).length; },
    key: (i) => Object.keys(values)[i] ?? null,
    getItem: (key) => Object.prototype.hasOwnProperty.call(values, key) ? values[key] : null,
    setItem: (key, value) => save(Object.assign(Object.create(null), values, { [key]: String(value) })),
    removeItem(key) {
      const next = Object.assign(Object.create(null), values);
      delete next[key];
      save(next);
    },
    clear: () => save(Object.create(null)),
  };
}
