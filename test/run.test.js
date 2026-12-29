import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { DEFAULT_TIMEOUT_MS, MAX_ATTEMPTS, run } from '../lib.js';

function createCore(inputs = {}) {
  const outputs = {};
  const secrets = [];
  const infos = [];
  const errors = [];
  let failed;

  return {
    getInput(name, options) {
      const raw = Object.hasOwn(inputs, name) ? String(inputs[name]) : '';
      if (options?.required && !raw) {
        throw new Error(`Input required and not supplied: ${name}`);
      }
      return raw.trim();
    },
    setSecret(value) {
      secrets.push(value);
    },
    setOutput(name, value) {
      outputs[name] = value;
    },
    setFailed(message) {
      failed = String(message);
    },
    info(message) {
      infos.push(String(message));
    },
    error(message) {
      errors.push(String(message));
    },
    outputs,
    secrets,
    infos,
    errors,
    get failed() {
      return failed;
    },
  };
}

function jsonResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    async text() {
      if (typeof body === 'string') {
        return body;
      }
      return JSON.stringify(body);
    },
  };
}

function mockFetch(queue) {
  const calls = [];
  const fetchFn = async (url, options) => {
    calls.push({ url, options });
    if (queue.length === 0) {
      throw new Error('unexpected extra fetch');
    }
    const next = queue.shift();
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
  return { fetchFn, calls };
}

const validInputs = {
  channel_access_token: 'test-token-abc',
  message: 'hello',
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  globalThis.fetch = async (url) => {
    throw new Error(`tests must not use global fetch (${url})`);
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('rejects missing token before sending a request', async () => {
  const core = createCore({ message: 'hello' });
  const { fetchFn, calls } = mockFetch([]);
  await run({ core, fetchFn, sleepFn: async () => {} });
  assert.equal(calls.length, 0);
  assert.match(core.failed, /channel_access_token/);
});

test('rejects empty token before sending a request', async () => {
  const core = createCore({ channel_access_token: '', message: 'hello' });
  const { fetchFn, calls } = mockFetch([]);
  await run({ core, fetchFn, sleepFn: async () => {} });
  assert.equal(calls.length, 0);
  assert.match(core.failed, /channel_access_token/);
});

test('rejects whitespace-only token before sending a request', async () => {
  const core = createCore({ channel_access_token: '   ', message: 'hello' });
  const { fetchFn, calls } = mockFetch([]);
  await run({ core, fetchFn, sleepFn: async () => {} });
  assert.equal(calls.length, 0);
  assert.match(core.failed, /channel_access_token/);
});

test('rejects missing message before sending a request', async () => {
  const core = createCore({ channel_access_token: 'test-token-abc' });
  const { fetchFn, calls } = mockFetch([]);
  await run({ core, fetchFn, sleepFn: async () => {} });
  assert.equal(calls.length, 0);
  assert.match(core.failed, /message/);
});

test('rejects empty message before sending a request', async () => {
  const core = createCore({ channel_access_token: 'test-token-abc', message: '' });
  const { fetchFn, calls } = mockFetch([]);
  await run({ core, fetchFn, sleepFn: async () => {} });
  assert.equal(calls.length, 0);
  assert.match(core.failed, /message/);
});

test('masks the channel access token with setSecret before the request', async () => {
  const core = createCore(validInputs);
  const { fetchFn } = mockFetch([
    jsonResponse(200, {}, { 'x-line-request-id': 'rid' }),
  ]);
  const order = [];
  const wrappedCore = {
    ...core,
    setSecret(value) {
      order.push('secret');
      core.setSecret(value);
    },
  };
  const wrappedFetch = async (...args) => {
    order.push('fetch');
    return fetchFn(...args);
  };

  await run({
    core: wrappedCore,
    fetchFn: wrappedFetch,
    sleepFn: async () => {},
    randomUUID: () => '11111111-1111-4111-8111-111111111111',
  });

  assert.deepEqual(core.secrets, ['test-token-abc']);
  assert.deepEqual(order, ['secret', 'fetch']);
  assert.equal(core.failed, undefined);
});

test('POSTs to the LINE broadcast endpoint with auth, JSON body, and retry key', async () => {
  const key = '11111111-1111-4111-8111-111111111111';
  const core = createCore(validInputs);
  const { fetchFn, calls } = mockFetch([
    jsonResponse(200, {}, { 'x-line-request-id': 'rid-ok' }),
  ]);

  await run({
    core,
    fetchFn,
    sleepFn: async () => {},
    randomUUID: () => key,
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.line.me/v2/bot/message/broadcast');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-token-abc');
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].options.headers['X-Line-Retry-Key'], key);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    messages: [{ type: 'text', text: 'hello' }],
  });
  assert.equal(core.failed, undefined);
  assert.equal(core.outputs.request_id, 'rid-ok');
});

test('reuses the same retry key and identical body across 5xx retries', async () => {
  const key = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const core = createCore(validInputs);
  const { fetchFn, calls } = mockFetch([
    jsonResponse(500, { message: 'internal' }, { 'x-line-request-id': 'r1' }),
    jsonResponse(200, {}, { 'x-line-request-id': 'r2' }),
  ]);
  const sleeps = [];

  await run({
    core,
    fetchFn,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    randomUUID: () => key,
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers['X-Line-Retry-Key'], key);
  assert.equal(calls[1].options.headers['X-Line-Retry-Key'], key);
  assert.equal(calls[0].options.body, calls[1].options.body);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(core.failed, undefined);
  assert.equal(core.outputs.request_id, 'r2');
});

test('does not derive the retry key from GITHUB_RUN_ID', async () => {
  process.env.GITHUB_RUN_ID = '123456789';
  const key = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const { fetchFn, calls } = mockFetch([
    jsonResponse(200, {}, { 'x-line-request-id': 'r' }),
  ]);

  try {
    await run({
      core: createCore(validInputs),
      fetchFn,
      sleepFn: async () => {},
      randomUUID: () => key,
    });
  } finally {
    delete process.env.GITHUB_RUN_ID;
  }

  assert.equal(calls[0].options.headers['X-Line-Retry-Key'], key);
});

test('uses optional retry_key input instead of generating one', async () => {
  const provided = '123e4567-e89b-12d3-a456-426614174000';
  let uuidCalls = 0;
  const { fetchFn, calls } = mockFetch([
    jsonResponse(200, {}, { 'x-line-request-id': 'r' }),
  ]);

  await run({
    core: createCore({ ...validInputs, retry_key: provided }),
    fetchFn,
    sleepFn: async () => {},
    randomUUID: () => {
      uuidCalls += 1;
      return 'should-not-be-used';
    },
  });

  assert.equal(uuidCalls, 0);
  assert.equal(calls[0].options.headers['X-Line-Retry-Key'], provided);
});

test('generates a different retry key per execution by default', async () => {
  const keys = [];
  const fetchFn = async (_url, options) => {
    keys.push(options.headers['X-Line-Retry-Key']);
    return jsonResponse(200, {}, { 'x-line-request-id': 'r' });
  };

  await run({ core: createCore(validInputs), fetchFn, sleepFn: async () => {} });
  await run({ core: createCore(validInputs), fetchFn, sleepFn: async () => {} });

  assert.equal(keys.length, 2);
  assert.notEqual(keys[0], keys[1]);
  assert.match(
    keys[0],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  assert.match(
    keys[1],
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
});

test('treats HTTP 409 as success and sets request id outputs', async () => {
  const core = createCore(validInputs);
  const { fetchFn, calls } = mockFetch([
    jsonResponse(
      409,
      { message: 'The retry key is already accepted' },
      {
        'x-line-request-id': 'new-id',
        'x-line-accepted-request-id': 'original-id',
      },
    ),
  ]);

  await run({
    core,
    fetchFn,
    sleepFn: async () => {
      throw new Error('should not sleep on 409');
    },
    randomUUID: () => 'k',
  });

  assert.equal(calls.length, 1);
  assert.equal(core.failed, undefined);
  assert.equal(core.outputs.request_id, 'new-id');
  assert.equal(core.outputs.accepted_request_id, 'original-id');
});

test('does not retry HTTP 400, 401, or 429', async () => {
  for (const status of [400, 401, 429]) {
    const core = createCore(validInputs);
    const { fetchFn, calls } = mockFetch([
      jsonResponse(status, { message: 'nope' }, { 'x-line-request-id': 'rid' }),
    ]);

    await run({
      core,
      fetchFn,
      sleepFn: async () => {
        throw new Error(`should not sleep on ${status}`);
      },
      randomUUID: () => 'k',
    });

    assert.equal(calls.length, 1, `status ${status} should not retry`);
    assert.match(core.failed, new RegExp(String(status)));
    assert.match(core.failed, /rid/);
    assert.match(core.failed, /nope/);
  }
});

test('includes error details and request id in the failure message', async () => {
  const core = createCore(validInputs);
  const { fetchFn } = mockFetch([
    jsonResponse(
      400,
      {
        message: 'The request body has 1 error(s)',
        details: [
          {
            message: 'Length must be between 0 and 5000',
            property: 'messages[0].text',
          },
        ],
      },
      { 'x-line-request-id': 'err-rid' },
    ),
  ]);

  await run({
    core,
    fetchFn,
    sleepFn: async () => {},
    randomUUID: () => 'k',
  });

  assert.match(core.failed, /400/);
  assert.match(core.failed, /err-rid/);
  assert.match(core.failed, /The request body has 1 error\(s\)/);
  assert.match(core.failed, /messages\[0\]\.text/);
  assert.match(core.failed, /Length must be between 0 and 5000/);
});

test('retries timeouts and network errors with exponential backoff', async () => {
  const timeoutErr = new DOMException(
    'The operation was aborted due to timeout',
    'TimeoutError',
  );
  const networkErr = new TypeError('fetch failed');
  const core = createCore(validInputs);
  const { fetchFn, calls } = mockFetch([
    timeoutErr,
    networkErr,
    jsonResponse(200, {}, { 'x-line-request-id': 'ok' }),
  ]);
  const sleeps = [];

  await run({
    core,
    fetchFn,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    randomUUID: () => 'k',
  });

  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(core.failed, undefined);
  assert.equal(core.outputs.request_id, 'ok');
});

test('gives up after bounded attempts on persistent 5xx', async () => {
  const core = createCore(validInputs);
  const { fetchFn, calls } = mockFetch([
    jsonResponse(500, { message: 'a' }, { 'x-line-request-id': '1' }),
    jsonResponse(502, { message: 'b' }, { 'x-line-request-id': '2' }),
    jsonResponse(
      503,
      { message: 'c', details: [{ message: 'unavailable', property: 'server' }] },
      { 'x-line-request-id': '3' },
    ),
  ]);

  await run({ core, fetchFn, sleepFn: async () => {}, randomUUID: () => 'k' });

  assert.equal(calls.length, MAX_ATTEMPTS);
  assert.match(core.failed, /503/);
  assert.match(core.failed, /request id: 3/);
  assert.match(core.failed, /unavailable/);
});

test('does not retry 4xx after a transient failure', async () => {
  const core = createCore(validInputs);
  const { fetchFn, calls } = mockFetch([
    jsonResponse(500, { message: 'temp' }, { 'x-line-request-id': '1' }),
    jsonResponse(400, { message: 'bad' }, { 'x-line-request-id': '2' }),
  ]);

  await run({ core, fetchFn, sleepFn: async () => {}, randomUUID: () => 'k' });

  assert.equal(calls.length, 2);
  assert.match(core.failed, /400/);
  assert.match(core.failed, /bad/);
});

test('applies AbortSignal.timeout with default and custom timeout_ms', async () => {
  const timeouts = [];
  const originalTimeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    timeouts.push(ms);
    return originalTimeout(ms);
  };

  try {
    const { fetchFn } = mockFetch([
      jsonResponse(200, {}, { 'x-line-request-id': 'r' }),
    ]);
    await run({
      core: createCore(validInputs),
      fetchFn,
      sleepFn: async () => {},
      randomUUID: () => 'k',
    });
    assert.deepEqual(timeouts, [DEFAULT_TIMEOUT_MS]);

    timeouts.length = 0;
    const { fetchFn: fetch2 } = mockFetch([
      jsonResponse(200, {}, { 'x-line-request-id': 'r' }),
    ]);
    await run({
      core: createCore({ ...validInputs, timeout_ms: '15000' }),
      fetchFn: fetch2,
      sleepFn: async () => {},
      randomUUID: () => 'k',
    });
    assert.deepEqual(timeouts, [15000]);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

test('rejects invalid timeout_ms before sending a request', async () => {
  const core = createCore({ ...validInputs, timeout_ms: 'nope' });
  const { fetchFn, calls } = mockFetch([]);
  await run({ core, fetchFn, sleepFn: async () => {} });
  assert.equal(calls.length, 0);
  assert.match(core.failed, /timeout_ms/);
});

test('includes the 429 message without retrying', async () => {
  const core = createCore(validInputs);
  const { fetchFn, calls } = mockFetch([
    jsonResponse(
      429,
      { message: 'You have reached your monthly limit.' },
      { 'x-line-request-id': 'rid-429' },
    ),
  ]);

  await run({
    core,
    fetchFn,
    sleepFn: async () => {
      throw new Error('should not sleep on 429');
    },
    randomUUID: () => 'k',
  });

  assert.equal(calls.length, 1);
  assert.match(core.failed, /You have reached your monthly limit/);
  assert.match(core.failed, /rid-429/);
});
