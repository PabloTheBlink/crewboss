/**
 * HTTP client for the crewboss admin panel.
 * Handles JSON serialization, same-origin credentials, structured API errors,
 * and 401 authentication failure callbacks.
 */
import { buildOperationRequest } from './schema.js';

export class ApiError extends Error {
  constructor(status, message, payload = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.payload = payload;
  }

  get isAuthError() {
    return this.status === 401 || this.status === 403;
  }
}

export function createApiClient({
  fetchImpl = globalThis.fetch?.bind(globalThis),
  onAuthError = null,
} = {}) {
  let bearerToken = null;

  async function request(method, url, body = undefined) {
    const headers = { Accept: 'application/json' };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    const init = {
      method,
      headers,
      credentials: 'same-origin',
    };
    if (method !== 'GET' && method !== 'HEAD') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }

    let res;
    try {
      res = await fetchImpl(url, init);
    } catch (err) {
      throw new ApiError(0, `Network error: ${err.message}`);
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = text; }
    }

    if (!res.ok) {
      const message = (data && typeof data === 'object' && typeof data.error === 'string')
        ? data.error
        : `HTTP ${res.status}`;
      const error = new ApiError(res.status, message, data);
      if (res.status === 401 && onAuthError) onAuthError(error);
      throw error;
    }

    return data;
  }

  async function getSchema() {
    return request('GET', '/api/schema');
  }

  async function whoami() {
    return request('GET', '/api/whoami');
  }

  async function login(token) {
    return request('POST', '/api/auth/login', { token });
  }

  async function logout() {
    return request('POST', '/api/auth/logout', {});
  }

  async function callOperation(op, values = {}) {
    const req = buildOperationRequest(op, values);
    return request(req.method, req.url, req.body);
  }

  function setBearerToken(token) {
    bearerToken = token ? String(token).trim() : null;
  }

  return {
    request,
    getSchema,
    whoami,
    login,
    logout,
    callOperation,
    setBearerToken,
  };
}
