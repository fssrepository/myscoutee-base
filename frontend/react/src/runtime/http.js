import { Observable, defer, map } from 'rxjs';

// Shared services derive request headers from a reusable set of defaults.
export class HttpHeaders extends Headers {
  set(name, value) {
    const next = new HttpHeaders(this);
    Headers.prototype.set.call(next, name, value);
    return next;
  }
}

export class HttpParams extends URLSearchParams {
  set(name, value) {
    const next = new HttpParams(this);
    URLSearchParams.prototype.set.call(next, name, value);
    return next;
  }
}

export class HttpRequest {
  constructor(method, url, body, { headers, params } = {}) {
    this.method = method.toUpperCase();
    this.url = url;
    this.headers = new Headers(headers);
    this.body = body;
    this.params = params;
  }
  clone({ setHeaders }) {
    const next = new HttpRequest(this.method, this.url, this.body, this);
    for (const [name, value] of Object.entries(setHeaders)) next.headers.set(name, value);
    return next;
  }
}

export class HttpResponse {
  constructor(response, body = response.body) {
    this.headers = response.headers ?? new Headers();
    this.status = response.status ?? 200;
    this.ok = response.ok ?? (this.status >= 200 && this.status < 300);
    this.body = body;
  }
}

export class HttpErrorResponse extends Error {
  constructor(status, error) {
    if (typeof status === 'object') ({ status, error } = status);
    super(error?.message ?? 'Request failed (' + status + ')');
    this.status = status;
    this.error = error;
  }
}

// HttpBackend is used directly to register or revoke a login. Workspace
// requests use the same backend after going through Base's interceptors.
export class HttpBackend {
  handle(request) {
    return new Observable(subscriber => {
      const controller = new AbortController();
      this.send(request, controller.signal).then(result => {
        subscriber.next(result);
        subscriber.complete();
      }, error => subscriber.error(error instanceof HttpErrorResponse ? error : new HttpErrorResponse(0, error)));
      return () => controller.abort();
    });
  }
  async send({ method, url, headers, params, body }, signal) {
    const target = new URL(url, document.baseURI);
    for (const [name, value] of new URLSearchParams(params)) target.searchParams.append(name, value);
    if (method !== 'GET' && method !== 'HEAD' && target.origin === location.origin && !headers.has('X-XSRF-TOKEN')) {
      const token = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/);
      if (token) headers.set('X-XSRF-TOKEN', decodeURIComponent(token[1]));
    }
    if (body != null && typeof body !== 'string' && !(body instanceof FormData || body instanceof Blob)) {
      if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      body = JSON.stringify(body);
    }
    const response = await fetch(target, { method, headers, body, signal, redirect: 'error' });
    const text = await response.text();
    let result = null;
    if (text) {
      try { result = JSON.parse(text); }
      catch (error) {
        if (response.ok) throw new HttpErrorResponse(response.status, error);
        result = text;
      }
    }
    if (!response.ok) throw new HttpErrorResponse(response.status, result);
    return new HttpResponse(response, result);
  }
}

export class HttpClient {
  constructor(handler) { this.handler = handler; }
  request(method, url, options = {}) {
    return defer(() => this.handler.handle(new HttpRequest(method, url, options.body, options))).pipe(map(response => response.body));
  }
  get(url, options) { return this.request('GET', url, options); }
  delete(url, options) { return this.request('DELETE', url, options); }
  post(url, body, options) { return this.request('POST', url, { ...options, body }); }
  patch(url, body, options) { return this.request('PATCH', url, { ...options, body }); }
  put(url, body, options) { return this.request('PUT', url, { ...options, body }); }
}
