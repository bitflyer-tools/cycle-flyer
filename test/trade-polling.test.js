const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const path = require('node:path');
const { runInNewContext } = require('node:vm');
const { test } = require('node:test');
const { buildSync } = require('esbuild');
const Stream = require('xstream').default;

globalThis.window = undefined;

const { outputFiles } = buildSync({
  stdin: {
    contents: ['trade', 'summary'].flatMap((component) => {
      const directory = component === 'trade' ? 'trade' : `trade/${component}`;
      return ['intent', 'model', 'request'].map((name) =>
        `export { ${name} as ${component}_${name} } from "./src/components/${directory}/${name}";`);
    }).concat(
      'export { request as board_request } from "./src/components/trade/board/request";',
      'export { parentOrderDetailBatchMs } from "./src/components/trade/parentOrderDetails";',
      'export { pollResponse } from "./src/components/trade/pollResponse";',
      'export { authorizeRequest, makeHTTPDriver, makeSignedHTTPDriver, unsignedRequests$ } from "./src/drivers/httpDriver";',
      'export { saveCredentials, currentCredentialVersion, initializeCredentials } from "./src/credentials";',
      'export { cancelOrders, cancelParentOrder, getExecutions, getParentOrders, limitOrder, parentOrdersPageSize, twapSliceOrder } from "./src/http";',
      'export { clearParentOrdersCategory } from "./src/components/trade/order/request";',
      'export { createOrderSubmissionState } from "./src/components/trade/orderSubmissionState";',
    ).join('\n'),
    resolveDir: path.join(__dirname, '..'),
  },
  bundle: true,
  packages: 'external',
  platform: 'node',
  write: false,
});
const localStorage = { getItem: () => null, removeItem() {} };
const loadComponents = (overrides = {}) => {
  const module = { exports: {} };
  runInNewContext(outputFiles[0].text, { module, require, localStorage, ...overrides });
  return module.exports;
};
const components = loadComponents();

const accountCategories = ['orders', 'parent-orders', 'positions'];
const otherAccountCategories = ['orders', 'positions'];
const initialCategories = [...accountCategories, 'collateral', 'status', 'board'];

test('Account polls bound pending signatures, discard expired results and resume after settlement', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const headers = { 'ACCESS-KEY': 'test-key' };
  const categories = ['orders', 'positions', 'collateral'];
  const paths = ['/v1/me/getchildorders', '/v1/me/getpositions', '/v1/me/getcollateral'];
  const payloads = {
    orders: [{ side: 'BUY', price: 100, outstanding_size: 1 }],
    positions: [{ side: 'BUY', price: 100, size: 1 }],
    collateral: { collateral: 100 },
    status: { health: 'NORMAL', state: 'RUNNING' },
  };
  const attempts = new Map();
  const finishSigning = [];
  const dispatched = [];
  let stalled = true;
  const renderer = loadComponents({
    setTimeout, clearTimeout, URL,
    window: { bitFlyerCredentials: {
      hasCredentials: async () => true,
      signRest: (_method, path) => {
        const endpoint = path.split('?')[0];
        if (!paths.includes(endpoint)) return Promise.resolve(headers);
        attempts.set(endpoint, (attempts.get(endpoint) ?? 0) + 1);
        return stalled ? new Promise((resolve) => finishSigning.push(resolve)) : Promise.resolve(headers);
      },
    } },
    require: (id) => id === '@cycle/http/lib/cjs/http-driver' ? {
      createResponse$: (request) => Stream.of({ request, text: '[]' }),
      optionsToSuperagent: (request) => ({
        timeout() { return this; },
        end(callback) {
          dispatched.push(request.category);
          callback(null, { request, text: JSON.stringify(payloads[request.category]) });
        },
      }),
    } : require(id),
  });
  await renderer.initializeCredentials();
  const requests$ = Stream.create();
  const HTTP = renderer.makeSignedHTTPDriver()(requests$);
  const idle = Stream.never();
  const socket = { childOrderEvent$: idle, executionBatch$: idle, parentOrderEvent$: idle, reconnect$: idle };
  const actions = renderer.trade_intent({ HTTP, socket });
  const initial = new Map();
  const unsigned = new Set();
  const updates = { orders: [], positions: [], collateral: [] };
  const subscriptions = [
    renderer.unsignedRequests$.subscribe({ next: (request) => unsigned.add(request) }),
    actions.onOrdersLoaded$.subscribe({ next: (orders) => updates.orders.push(orders[0].price) }),
    actions.onPositionsLoaded$.subscribe({ next: ({ position }) => updates.positions.push(position.price) }),
    renderer.pollResponse(HTTP.select('collateral'), (value) => value.collateral)
      .subscribe({ next: (value) => updates.collateral.push(value) }),
    Stream.merge(renderer.trade_request(actions), renderer.summary_request()).subscribe({ next: (request) => {
      if (!initial.has(request.category)) initial.set(request.category, request);
      requests$.shamefullySendNext(request);
    } }),
  ];
  t.after(() => subscriptions.forEach((subscription) => subscription.unsubscribe()));
  const tick = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  const signCounts = () => paths.map((path) => attempts.get(path));
  const accountDispatches = () => dispatched.filter((category) => categories.includes(category)).sort();

  await flush();
  await tick(14999);
  assert.deepEqual(signCounts(), [1, 1, 1]);
  assert.ok(categories.every((category) => !unsigned.has(initial.get(category))));
  await tick(1);
  assert.ok(categories.every((category) => unsigned.has(initial.get(category))));

  for (let elapsed = 15000; elapsed < 60000; elapsed += 5000) await tick(5000);
  assert.deepEqual(signCounts(), [1, 1, 1]);
  assert.deepEqual(accountDispatches(), []);

  stalled = false;
  finishSigning.forEach((resolve) => resolve(headers));
  await flush();
  assert.deepEqual(accountDispatches(), []);
  await tick(10000);
  await tick(5000);
  assert.deepEqual(signCounts(), [2, 2, 2]);
  assert.deepEqual(accountDispatches(), ['collateral', 'orders', 'positions']);
  assert.deepEqual(updates, { orders: [100], positions: [100], collateral: [100] });
});

for (const stalledPage of ['first', 'continuation']) {
  test(`Trade recovers from stalled signing on the ${stalledPage} parent-order page`, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const headers = { 'ACCESS-KEY': 'test-key' };
    const dispatched = [];
    let finishSigning;
    const renderer = loadComponents({
      setTimeout, clearTimeout, URL,
      window: { bitFlyerCredentials: {
        hasCredentials: async () => true,
        signRest: async (_method, path) => {
          const url = new URL(path, 'https://api.bitflyer.jp');
          const page = url.searchParams.has('before') ? 'continuation' : 'first';
          if (url.pathname === '/v1/me/getparentorders' && page === stalledPage && !finishSigning) {
            return new Promise((resolve) => { finishSigning = resolve; });
          }
          return headers;
        },
      } },
      require: (id) => id === '@cycle/http/lib/cjs/http-driver' ? {
        createResponse$: (request) => {
          const fullPage = stalledPage === 'continuation' && !dispatched.includes('parent-orders');
          dispatched.push(request.category);
          const orders = request.category !== 'parent-orders' ? []
            : fullPage ? Array.from({ length: renderer.parentOrdersPageSize }, (_, id) => ({ id, parent_order_id: `partial-${id}` }))
              : [{ parent_order_id: 'recovered' }];
          return Stream.fromPromise(Promise.resolve({ request, text: JSON.stringify(orders) }));
        },
        optionsToSuperagent: (request) => ({
          timeout() { return this; },
          end(callback) { callback(null, { request, text: '[]' }); },
        }),
      } : require(id),
    });
    await renderer.initializeCredentials();
    const requests$ = Stream.create();
    const HTTP = renderer.makeSignedHTTPDriver()(requests$);
    const idle = Stream.never();
    const actions = renderer.trade_intent({
      HTTP, socket: { childOrderEvent$: idle, executionBatch$: idle, parentOrderEvent$: idle, reconnect$: idle },
    });
    let state;
    const unsigned = [];
    const subscriptions = [
      renderer.trade_model(actions).subscribe({ next: (reduce) => { state = reduce(state); } }),
      renderer.unsignedRequests$.subscribe({ next: ({ category }) => unsigned.push(category) }),
      renderer.trade_request(actions).subscribe({ next: (request) => requests$.shamefullySendNext(request) }),
    ];
    t.after(() => subscriptions.forEach((subscription) => subscription.unsubscribe()));
    const lists = () => dispatched.filter((category) => category.startsWith('parent-orders'));

    await flush();
    assert.equal(typeof finishSigning, 'function');
    const beforeExpiry = stalledPage === 'first' ? [] : ['parent-orders'];
    t.mock.timers.tick(10000);
    await flush();
    t.mock.timers.tick(4999);
    await flush();
    assert.deepEqual(lists(), beforeExpiry);
    assert.deepEqual(unsigned, []);
    assert.deepEqual(Object.keys(state.parentStopOrders), []);

    t.mock.timers.tick(1);
    await flush();
    assert.deepEqual(unsigned, [stalledPage === 'first' ? 'parent-orders' : 'parent-orders-page']);
    assert.deepEqual(lists(), [...beforeExpiry, 'parent-orders']);
    assert.deepEqual(Object.keys(state.parentStopOrders), ['recovered']);

    finishSigning(headers);
    await flush();
    assert.deepEqual(lists(), [...beforeExpiry, 'parent-orders']);
    assert.deepEqual(Object.keys(state.parentStopOrders), ['recovered']);
  });
}

for (const stalledPage of ['first', 'continuation']) {
  test(`Clear Orders reports a signing timeout on the ${stalledPage} parent-order page and unlocks`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const headers = { 'ACCESS-KEY': 'test-key' };
    const dispatched = [];
    let finishSigning;
    const renderer = loadComponents({
      setTimeout, clearTimeout, URL, Date,
      window: { bitFlyerCredentials: {
        hasCredentials: async () => true,
        signRest: async (_method, path) => {
          const url = new URL(path, 'https://api.bitflyer.jp');
          const page = url.searchParams.has('before') ? 'continuation' : 'first';
          return url.pathname === '/v1/me/getparentorders' && page === stalledPage
            ? new Promise((resolve) => { finishSigning = resolve; })
            : headers;
        },
      } },
      require: (id) => id === '@cycle/http/lib/cjs/http-driver' ? {
        createResponse$: (request) => {
          dispatched.push(request.category);
          const orders = Array.from({ length: renderer.parentOrdersPageSize },
            (_, id) => ({ id: id + 1, parent_order_id: `JCO-${id}` }));
          return Stream.of({ request, text: JSON.stringify(orders) });
        },
        optionsToSuperagent: (request) => ({
          timeout() { return this; },
          end(callback) {
            dispatched.push(request.category);
            callback(null, { request, text: '{}' });
          },
        }),
      } : require(id),
    });
    await renderer.initializeCredentials();
    const requests$ = Stream.create();
    const submission = renderer.createOrderSubmissionState(renderer.makeSignedHTTPDriver()(requests$));
    const category = renderer.clearParentOrdersCategory;
    let state = { histories: [], orders: [{}] };
    let isOrdering;
    const subscriptions = [
      submission.orderRequests$.subscribe({ next: (request) => requests$.shamefullySendNext(request) }),
      submission.reducer$.subscribe({ next: (reduce) => { state = reduce(state); } }),
      submission.isOrdering$.subscribe({ next: (value) => { isOrdering = value; } }),
    ];
    t.after(() => subscriptions.forEach((subscription) => subscription.unsubscribe()));
    submission.submit({ requests: [renderer.cancelOrders(), { ...renderer.getParentOrders(), category }] });
    await flush();

    const expectedDispatches = stalledPage === 'first' ? ['cancel-orders'] : ['cancel-orders', category];
    assert.deepEqual(dispatched, expectedDispatches);
    assert.equal(typeof finishSigning, 'function');
    assert.deepEqual(Array.from(state.orders), []);
    t.mock.timers.tick(14999);
    await flush();
    assert.equal(isOrdering, true);
    assert.equal(state.parentOrderClearError, undefined);

    t.mock.timers.tick(1);
    await flush();
    assert.equal(isOrdering, false);
    assert.equal(state.parentOrderClearError, 'Could not load active parent orders. Parent orders could not be cleared.');
    finishSigning(headers);
    await flush();
    assert.deepEqual(dispatched, expectedDispatches);
  });
}

const signingDeadlineRequests = [
  ['limit order', (renderer) => renderer.limitOrder(50000, 0.01, 'BUY')],
  ['child-order cancellation', (renderer) => renderer.cancelOrders()],
  ['parent-order cancellation', (renderer) => renderer.cancelParentOrder('parent')],
  ['TWAP slice', (renderer) => renderer.twapSliceOrder(0.01, 'BUY', Symbol('schedule'))],
  ['execution history', (renderer) => renderer.getExecutions()],
  ['older execution page', (renderer) => renderer.getExecutions(50)],
];

for (const [label, makeRequest] of signingDeadlineRequests) {
  test(`Expires stalled signing for ${label} and dispatches only the retry`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const headers = { 'ACCESS-KEY': 'test-key' };
    const dispatched = [];
    const unsigned = [];
    let finishSigning;
    const renderer = loadComponents({
      setTimeout, clearTimeout,
      window: { bitFlyerCredentials: {
        hasCredentials: async () => true,
        signRest: () => finishSigning ? Promise.resolve(headers)
          : new Promise((resolve) => { finishSigning = resolve; }),
      } },
      require: (id) => id === '@cycle/http/lib/cjs/http-driver' ? {
        optionsToSuperagent: (request) => ({
          timeout() { return this; },
          end(callback) {
            dispatched.push(request);
            callback(null, { text: '[]' });
          },
        }),
      } : require(id),
    });
    await renderer.initializeCredentials();
    const requests$ = Stream.create();
    renderer.makeSignedHTTPDriver()(requests$);
    const failures = renderer.unsignedRequests$.subscribe({ next: (request) => unsigned.push(request) });
    t.after(() => failures.unsubscribe());

    await flush();
    const stalled = makeRequest(renderer);
    assert.ok(stalled);
    requests$.shamefullySendNext(stalled);
    await flush();
    assert.equal(typeof finishSigning, 'function');
    t.mock.timers.tick(14999);
    await flush();
    assert.deepEqual(unsigned, []);
    assert.deepEqual(dispatched, []);

    t.mock.timers.tick(1);
    await flush();
    assert.equal(unsigned.length, 1);
    assert.equal(unsigned[0], stalled);
    assert.deepEqual(dispatched, []);

    const retry = makeRequest(renderer);
    requests$.shamefullySendNext(retry);
    await flush();
    assert.equal(unsigned.length, 1);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].url, retry.url);
    assert.equal(dispatched[0].headers['ACCESS-KEY'], headers['ACCESS-KEY']);

    finishSigning(headers);
    await flush();
    assert.equal(dispatched.length, 1);
    assert.equal(unsigned.length, 1);
  });
}

test('Trade retries a parent-order detail after signing expires and displays its stop marker', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const headers = { 'ACCESS-KEY': 'test-key' };
  const parent = { parent_order_id: 'detail' };
  const detail = {
    ...parent,
    parameters: [{ condition_type: 'STOP', side: 'SELL', size: 0.1, trigger_price: 200 }],
  };
  const attempts = [];
  const dispatched = [];
  let finishSigning;
  let flushDetailBatch;
  const renderer = loadComponents({
    setTimeout: (callback, delay) => {
      if (delay !== renderer.parentOrderDetailBatchMs) return setTimeout(callback, delay);
      flushDetailBatch = callback;
      return undefined;
    },
    clearTimeout, URL,
    window: { bitFlyerCredentials: {
      hasCredentials: async () => true,
      signRest: async (_method, path) => {
        const url = new URL(path, 'https://api.bitflyer.jp');
        if (url.pathname === '/v1/me/getparentorder') {
          attempts.push(url.searchParams.get('parent_order_id'));
          if (!finishSigning) return new Promise((resolve) => { finishSigning = resolve; });
        }
        return headers;
      },
    } },
    require: (id) => id === '@cycle/http/lib/cjs/http-driver' ? {
      createResponse$: (request) => {
        dispatched.push(request.category);
        const body = request.category === 'parent-order' ? detail : [parent];
        return Stream.fromPromise(Promise.resolve({ request, text: JSON.stringify(body) }));
      },
      optionsToSuperagent: (request) => ({
        timeout() { return this; },
        end(callback) { callback(null, { request, text: '[]' }); },
      }),
    } : require(id),
  });
  await renderer.initializeCredentials();
  const requests$ = Stream.create();
  const HTTP = renderer.makeSignedHTTPDriver()(requests$);
  const idle = Stream.never();
  const actions = renderer.trade_intent({
    HTTP, socket: { childOrderEvent$: idle, executionBatch$: idle, parentOrderEvent$: idle, reconnect$: idle },
  });
  let state;
  const detailRequests = [];
  const unsigned = [];
  const subscriptions = [
    renderer.trade_model(actions).subscribe({ next: (reduce) => { state = reduce(state); } }),
    renderer.unsignedRequests$.subscribe({ next: (request) => unsigned.push(request) }),
    renderer.trade_request(actions).subscribe({ next: (request) => {
      if (request.category === 'parent-order') detailRequests.push(request);
      requests$.shamefullySendNext(request);
    } }),
  ];
  t.after(() => subscriptions.forEach((subscription) => subscription.unsubscribe()));
  const tick = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  const markerPrices = () => Array.from(state.parentStopOrders.detail, ({ price }) => price);

  await flush();
  await tick(10000);
  await tick(4999);
  assert.deepEqual(dispatched, ['parent-orders', 'parent-orders']);
  assert.deepEqual(attempts, ['detail']);
  assert.deepEqual(unsigned, []);
  assert.deepEqual(markerPrices(), []);

  await tick(1);
  assert.equal(unsigned.length, 1);
  assert.equal(unsigned[0], detailRequests[0]);
  assert.deepEqual(attempts, ['detail']);

  await tick(5000);
  assert.deepEqual(attempts, ['detail', 'detail']);
  assert.deepEqual(dispatched, ['parent-orders', 'parent-orders', 'parent-orders', 'parent-order']);
  assert.deepEqual(markerPrices(), []);
  assert.equal(typeof flushDetailBatch, 'function');
  flushDetailBatch();
  assert.deepEqual(markerPrices(), [200]);

  finishSigning(headers);
  await flush();
  assert.equal(dispatched.filter((category) => category === 'parent-order').length, 1);
  assert.deepEqual(markerPrices(), [200]);
});

for (const [key, secret] of [['', ''], ['key', ''], ['', 'secret'], ['key', 'secret']]) {
  test(`Trade polls with API key ${key ? 'present' : 'absent'} and secret ${secret ? 'present' : 'absent'}`, async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    await components.saveCredentials(key && secret ? { key, secret } : null);
    const reconnect$ = Stream.create();
    const connected$ = Stream.createWithMemory();
    connected$.shamefullySendNext(false);
    const parentOrders$ = Stream.create();
    const request = { credentialVersion: components.currentCredentialVersion() };
    const parentResponse$ = Object.assign(Stream.create(), { request });
    const idle = Stream.never();
    const actions = components.trade_intent({
      socket: { reconnect$, childOrderEvent$: idle, executionBatch$: idle, parentOrderEvent$: idle },
      HTTP: { select: (category) => category === 'parent-orders' ? parentOrders$ : idle },
    });
    const categories = [];
    const subscription = Stream.merge(
      components.trade_request(actions), components.summary_request(), components.board_request(connected$),
    ).subscribe({ next: (request) => categories.push(request.category) });
    t.after(() => subscription.unsubscribe());
    const takeCategories = () => categories.splice(0).sort();
    const authenticated = key && secret;

    await Promise.resolve();
    assert.deepEqual(takeCategories(), (authenticated ? [...initialCategories] : ['board', 'status']).sort());

    if (authenticated) {
      parentOrders$.shamefullySendNext(parentResponse$);
    }
    connected$.shamefullySendNext(true);
    reconnect$.shamefullySendNext(null);
    await Promise.resolve();
    assert.deepEqual(takeCategories(), ['board']);
    t.mock.timers.tick(500);
    assert.deepEqual(takeCategories(), authenticated ? otherAccountCategories : []);

    t.mock.timers.tick(9500);
    assert.deepEqual(takeCategories(), authenticated ? otherAccountCategories : []);
    t.mock.timers.tick(1000);
    parentResponse$.shamefullySendNext({ text: '[{"parent_order_id":"parent-id"}]' });
    parentResponse$.shamefullySendComplete();
    assert.deepEqual(takeCategories(), authenticated ? ['parent-order', 'parent-orders'] : []);

    t.mock.timers.tick(4000);
    assert.deepEqual(takeCategories(), authenticated ? ['board', 'collateral'] : ['board']);
    t.mock.timers.tick(15000);
    assert.deepEqual(takeCategories(), (authenticated
      ? ['board', 'collateral', 'status', ...otherAccountCategories, ...otherAccountCategories]
      : ['board', 'status']).sort());
  });
}

test('keeps active order markers after a failed or malformed poll and applies the next valid poll', () => {
  const responses = Stream.create();
  const idle = Stream.never();
  const actions = components.trade_intent({
    socket: { childOrderEvent$: idle, executionBatch$: idle, parentOrderEvent$: idle, reconnect$: idle },
    HTTP: { select: (category) => category === 'orders' ? responses : idle },
  });
  let state;
  const subscription = components.trade_model(actions).subscribe({
    next: (reduce) => { state = reduce(state); },
    error: (error) => { throw error; },
  });
  const respond = (orders) => responses.shamefullySendNext(Stream.of({ text: JSON.stringify(orders), request: { credentialVersion: components.currentCredentialVersion() } }));

  try {
    respond([{ side: 'BUY', price: 50000, size: 0.05, outstanding_size: 0.02 }]);
    assert.deepEqual(Array.from(state.orders, (order) => ({ ...order })), [
      { side: 'BUY', price: 50000, size: 0.02 },
    ]);
    const lastValidState = state;

    responses.shamefullySendNext(Stream.throw(new Error('Order poll failed')));
    assert.equal(state, lastValidState);

    respond([null]);
    assert.equal(state, lastValidState);

    respond([{ side: 'SELL', price: 51000, outstanding_size: 0.03 }]);
    assert.deepEqual(Array.from(state.orders, (order) => ({ ...order })), [
      { side: 'SELL', price: 51000, size: 0.03 },
    ]);

    respond([]);
    assert.equal(state.orders.length, 0);
  } finally {
    subscription.unsubscribe();
  }
});

const tests = [
  {
    component: 'trade', category: 'positions',
    first: [{ side: 'SELL', price: 100, size: 1 }],
    invalid: [null, [{ side: 'SELL', price: 100, size: '1' }]],
    next: [],
    read: (state) => state.position.size, expected: [-1, 0],
  },
  {
    component: 'summary', category: 'collateral',
    first: { collateral: 100 }, invalid: [{}, { collateral: '100' }],
    next: { collateral: 0 },
    read: (state) => state.collateral, expected: [100, 0],
  },
  {
    component: 'summary', category: 'status',
    first: { health: 'NORMAL', state: 'RUNNING' },
    invalid: [null, { health: 'NORMAL' }],
    next: { health: 'BUSY', state: 'RUNNING' },
    read: (state) => state.marketState.health, expected: ['NORMAL', 'BUSY'],
  },
];

for (const { component, category, first, invalid, next, read, expected } of tests) {
  test(`${category} keeps its last valid state and recovers on the next valid poll`, () => {
    const responses = Stream.create();
    const idle = Stream.never();
    const dom = { select: () => dom, events: () => idle };
    const actions = components[`${component}_intent`]({
      DOM: dom,
      storage: { local: { getItem: () => idle } },
      socket: { connected$: Stream.of(true), board$: idle, executionBatch$: idle, childOrderEvent$: idle, parentOrderEvent$: idle, reconnect$: idle },
      HTTP: { select: (name) => name === category ? responses : idle },
    });

    let state;
    const subscription = components[`${component}_model`](actions).subscribe({
      next: (reduce) => { state = reduce(state); },
      error: (error) => { throw error; },
    });
    const respond = (text, credentialVersion = components.currentCredentialVersion()) =>
      responses.shamefullySendNext(Stream.of({ text, request: { credentialVersion } }));

    try {
      respond(JSON.stringify(first));
      assert.equal(read(state), expected[0]);
      const lastValidState = state;

      if (category !== 'status') {
        respond(JSON.stringify(next), -1);
        assert.equal(state, lastValidState);
      }
      respond('upstream unavailable');
      // positions also marks positionStale on an unparsable response, so from here on only the
      // position itself (not the whole state reference) is guaranteed to stay unchanged.
      const assertUnaffected = () => category === 'positions'
        ? assert.equal(read(state), expected[0])
        : assert.equal(state, lastValidState);
      assertUnaffected();
      for (const value of invalid) {
        respond(JSON.stringify(value));
        assertUnaffected();
      }

      respond(JSON.stringify(next));
      assert.equal(read(state), expected[1]);
    } finally {
      subscription.unsubscribe();
    }
  });
}

test('marks the position snapshot stale after a failed refresh and fresh again after a valid one', () => {
  const responses = Stream.create();
  const idle = Stream.never();
  const actions = components.trade_intent({
    socket: { childOrderEvent$: idle, executionBatch$: idle, parentOrderEvent$: idle, reconnect$: idle },
    HTTP: { select: (category) => category === 'positions' ? responses : idle },
  });
  let state;
  const subscription = components.trade_model(actions).subscribe({
    next: (reduce) => { state = reduce(state); },
    error: (error) => { throw error; },
  });
  const respond = (text) => responses.shamefullySendNext(Stream.of({ text, request: { credentialVersion: components.currentCredentialVersion() } }));
  const failedPoll = (credentialVersion = components.currentCredentialVersion()) =>
    Object.assign(Stream.throw(new Error('Position poll failed')), { request: { credentialVersion } });

  try {
    respond(JSON.stringify([{ side: 'BUY', price: 100, size: 0.1 }]));
    assert.equal(state.positionStale, false);

    responses.shamefullySendNext(failedPoll());
    assert.equal(state.positionStale, true);

    respond(JSON.stringify([]));
    assert.equal(state.positionStale, false);
    assert.equal(state.position.size, 0);

    respond('not json');
    assert.equal(state.positionStale, true);

    respond(JSON.stringify([{ side: 'SELL', price: 100, size: 0.2 }]));
    assert.equal(state.positionStale, false);
    assert.equal(state.position.size, -0.2);
  } finally {
    subscription.unsubscribe();
  }
});

test('keeps the new position fresh when a poll from the previous credentials fails', async (t) => {
  const responses = Stream.create();
  const idle = Stream.never();
  const actions = components.trade_intent({
    socket: { childOrderEvent$: idle, executionBatch$: idle, parentOrderEvent$: idle, reconnect$: idle },
    HTTP: { select: (category) => category === 'positions' ? responses : idle },
  });
  let state;
  const subscription = components.trade_model(actions).subscribe({
    next: (reduce) => { state = reduce(state); },
    error: (error) => { throw error; },
  });
  t.after(() => subscription.unsubscribe());

  const oldRequest = { credentialVersion: components.currentCredentialVersion() };
  const oldResponse = Object.assign(Stream.create(), { request: oldRequest });
  responses.shamefullySendNext(oldResponse);
  await components.saveCredentials({ key: 'new-key', secret: 'new-secret' });

  const request = { credentialVersion: components.currentCredentialVersion() };
  responses.shamefullySendNext(Stream.of({ text: '[{"side":"BUY","price":100,"size":1}]', request }));
  assert.equal(state.position.size, 1);
  assert.equal(state.positionStale, false);
  const freshState = state;

  oldResponse.shamefullySendError(new Error('Position poll failed'));
  assert.equal(state, freshState);

  // Deliver another old response stream late so its sequence cannot mask the version check.
  const lateResponse = Object.assign(Stream.throw(new Error('Position poll failed')), { request: oldRequest });
  responses.shamefullySendNext(lateResponse);
  assert.equal(state, freshState);
});

const positionCloseId = Symbol('position close');
const accountPolls = [
  ['orders', 'onOrdersLoaded$', (price) => [{ price }], (orders) => orders[0].price],
  ['positions', 'onPositionsLoaded$',
    (price) => [{ side: 'BUY', price, size: 1 }], (result) => {
      assert.equal(result.positionCloseId, positionCloseId);
      return result.position.price;
    }],
];

for (const [category, action, payload, read] of accountPolls) {
  const observe = (t) => {
    const responses = Stream.create();
    const idle = Stream.never();
    const actions = components.trade_intent({
      socket: { executionBatch$: idle, childOrderEvent$: idle, parentOrderEvent$: idle, reconnect$: idle },
      HTTP: { select: (name) => name === category ? responses : idle },
    });
    const values = [];
    const subscription = actions[action].subscribe({ next: (value) => values.push(read(value)) });
    t.after(() => subscription.unsubscribe());

    const announce = (value, delay, credentialVersion = components.currentCredentialVersion()) => {
      const response = Stream.create();
      responses.shamefullySendNext(response);
      setTimeout(() => {
        response.shamefullySendNext({ text: JSON.stringify(payload(value)), request: { credentialVersion, positionCloseId } });
        response.shamefullySendComplete();
      }, delay);
    };

    t.mock.timers.enable({ apis: ['setTimeout'] });
    return { values, announce };
  };

  test(`${category} applies 11-second responses with a 10-second polling interval`, (t) => {
    const { values, announce } = observe(t);
    announce(1, 11000);
    t.mock.timers.tick(10000);
    announce(2, 11000);
    t.mock.timers.tick(1000);
    assert.deepEqual(values, [1]);

    t.mock.timers.tick(9000);
    announce(3, 11000);
    t.mock.timers.tick(1000);
    assert.deepEqual(values, [1, 2]);
  });

  test(`${category} ignores a newer response from stale credentials`, (t) => {
    const { values, announce } = observe(t);
    announce(1, 15000);
    announce(2, 1000, -1);
    t.mock.timers.tick(1000);
    assert.deepEqual(values, []);
    t.mock.timers.tick(14000);
    assert.deepEqual(values, [1]);
  });

  test(`${category} ignores older responses after applying a newer result`, (t) => {
    const { values, announce } = observe(t);
    announce(1, 15000);
    t.mock.timers.tick(10000);
    announce(2, 1000);
    t.mock.timers.tick(1000);
    assert.deepEqual(values, [2]);

    announce(3, 11000);
    t.mock.timers.tick(4000);
    assert.deepEqual(values, [2]);
    t.mock.timers.tick(7000);
    assert.deepEqual(values, [2, 3]);
  });
}

for (const category of ['orders', 'positions', 'collateral', 'status']) {
  test(`${category} transport bounds stalled polls and accepts delayed and recovery responses`, { timeout: 5000 }, async (t) => {
    const server = createServer();
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');

    const requests = Stream.create();
    const responses = components.makeHTTPDriver()(requests).select(category);
    const failures = [];
    let outstanding = 0;
    const transport = responses.subscribe({ next: (response) => {
      outstanding++;
      response.addListener({
        error: (error) => { failures.push(error); outstanding--; },
        complete: () => { outstanding--; },
      });
    } });
    const values = [];
    const applied = Stream.create();
    const polls = components.pollResponse(responses, (value) => value).subscribe({ next: (value) => {
      values.push(value);
      applied.shamefullySendNext(value);
    } });
    t.after(() => { polls.unsubscribe(); transport.unsubscribe(); });

    const sendPoll = async () => {
      const incoming = once(server, 'request');
      requests.shamefullySendNext({ url: `http://127.0.0.1:${server.address().port}`, category, method: 'GET' });
      const [, response] = await incoming;
      return { response, closed: once(response, 'close') };
    };
    const succeed = async ({ response }, value) => {
      const next = new Promise((resolve) => applied.take(1).addListener({ next: resolve }));
      response.end(JSON.stringify(value));
      assert.equal(await next, value);
    };

    t.mock.timers.enable({ apis: ['setTimeout'] });
    const initial = await sendPoll();
    t.mock.timers.tick(10000);
    let stalled = await sendPoll();
    t.mock.timers.tick(1000);
    await succeed(initial, 1);
    t.mock.timers.tick(9000);

    for (let round = 1; round <= 3; round++) {
      const next = await sendPoll();
      assert.equal(outstanding, 2);
      t.mock.timers.tick(5000);
      await stalled.closed;
      assert.equal(stalled.response.writableFinished, false);
      assert.equal(failures.length, round);
      assert.equal(failures.at(-1).code, 'ECONNABORTED');
      assert.equal(outstanding, 1);
      stalled = next;
      t.mock.timers.tick(5000);
    }

    await succeed(await sendPoll(), 2);
    t.mock.timers.tick(5000);
    await stalled.closed;
    assert.equal(outstanding, 0);
    assert.deepEqual(values, [1, 2]);
  });
}
