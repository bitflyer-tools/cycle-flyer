const assert = require('node:assert/strict');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');
globalThis.window = {};
const { mockDOMSource } = require('@cycle/dom');
delete globalThis.window;
const { StateSource } = require('@cycle/state');
const { routerify } = require('cyclic-router');
const switchPath = require('switch-path').default;
const { buildSync } = require('esbuild');
const { default: Stream } = require('xstream');

const { outputFiles: [bundle] } = buildSync({
  stdin: {
    contents: "export { Root } from './src/components'; export * from './src/http';",
    resolveDir: require('node:path').join(__dirname, '..'),
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  packages: 'external',
  loader: { '.styl': 'empty' },
  write: false,
});

const app = { exports: {} };
compileFunction(bundle.text, ['require', 'module', 'localStorage'])(
  require, app, { 'api-key': 'test', 'api-secret': 'test' },
);
const { Root, cancelOrders, limitOrder, marketOrder, stopOrder, twapSliceOrder } = app.exports;

function appHarness(t) {
  const responses = new Map();
  const select = (category) => {
    if (!responses.has(category)) responses.set(category, Stream.create());
    return responses.get(category);
  };
  const executionBatch$ = Stream.create();
  const childOrderEvent$ = Stream.create();
  const state$ = Stream.createWithMemory();
  const app = routerify(Root, switchPath)({
    DOM: mockDOMSource({}),
    HTTP: { select },
    history: Stream.of({ pathname: '/' }),
    socket: {
      connected$: Stream.of(true),
      board$: Stream.never(),
      execution$: Stream.never(),
      executionBatch$,
      childOrderEvent$,
      parentOrderEvent$: Stream.never(),
      reconnect$: Stream.never(),
    },
    state: new StateSource(state$, 'state'),
    storage: { local: { getItem: () => Stream.never() } },
  });
  let state;
  const stateSubscription = app.state.subscribe({
    next: (reducer) => {
      state = reducer(state);
      state$.shamefullySendNext(state);
    },
  });
  const sounds = [];
  const soundSubscription = app.sound.subscribe({ next: (sound) => sounds.push(sound) });
  const notifications = [];
  const notificationSubscription = app.notification.subscribe({ next: (notification) => notifications.push(notification) });
  t.after(() => {
    soundSubscription.unsubscribe();
    notificationSubscription.unsubscribe();
    stateSubscription.unsubscribe();
  });

  return {
    executionBatch$,
    childOrderEvent$,
    notifications,
    sounds,
    histories: () => state.trade.histories,
    submit(input) {
      const request = { ...input, credentialVersion: 0 };
      const response$ = Stream.createWithMemory();
      response$.request = request;
      select(request.category).shamefullySendNext(response$);
      return {
        accept: (body) => {
          response$.shamefullySendNext({ request, status: 200, text: JSON.stringify(body) });
          response$.shamefullySendComplete();
        },
        reject: (status = 400) => response$.shamefullySendError({
          response: { request, status, text: JSON.stringify({ status: -1, error_message: 'Order rejected' }) },
        }),
        timeout: () => response$.shamefullySendError({ code: 'ECONNABORTED', errno: 'ETIME' }),
      };
    },
  };
}

test('notifies for submissions, TWAP slices, cancellations, and private executions', (t) => {
  const app = appHarness(t);
  app.submit(marketOrder(0.01, 'BUY')).timeout();
  app.submit(limitOrder(100, 0.01, 'BUY')).accept({ child_order_acceptance_id: 'JRF-child' });
  app.submit(stopOrder(90, 0.01, 'SELL')).accept({ parent_order_acceptance_id: 'JRF-parent' });
  app.submit(twapSliceOrder(0.01, 'SELL', Symbol())).reject();
  app.submit(cancelOrders()).accept({});
  app.executionBatch$.shamefullySendNext([{ price: 100, size: 0.01, side: 'BUY' }]);
  app.childOrderEvent$.shamefullySendNext({ event_type: 'ORDER' });

  const orderNotifications = [
    { operation: 'submission', status: 'unconfirmed' },
    { operation: 'submission', status: 'success' },
    { operation: 'submission', status: 'success' },
    { operation: 'submission', status: 'failed' },
    { operation: 'cancellation', status: 'success' },
  ];
  assert.deepEqual(app.notifications, orderNotifications);

  const execution = { event_type: 'EXECUTION', side: 'BUY', price: 100, size: 0.01 };
  app.childOrderEvent$.shamefullySendNext(execution);
  app.childOrderEvent$.shamefullySendNext(execution);
  assert.deepEqual(app.sounds, ['failure', 'success', 'success', 'failure', 'success', 'execution', 'execution']);
  assert.deepEqual(app.notifications, [...orderNotifications, 'execution', 'execution']);
  assert.deepEqual(app.histories().map(({ name }) => name), [
    'Executed', 'Executed', 'Cancel', 'TWAP', 'Stop', 'Limit', 'Market',
  ]);
  assert.equal(app.histories().at(-1).status, 'unconfirmed');
  assert.equal(app.histories().at(-1).timedOut, true);
});

for (const status of [408, 504]) {
  test(`notifies that order writes are unconfirmed after HTTP ${status}`, (t) => {
    const app = appHarness(t);
    app.submit(marketOrder(0.01, 'BUY')).reject(status);
    app.submit(twapSliceOrder(0.01, 'SELL', Symbol())).reject(status);
    app.submit(cancelOrders()).reject(status);

    assert.deepEqual(app.notifications, [
      { operation: 'submission', status: 'unconfirmed' },
      { operation: 'submission', status: 'unconfirmed' },
      { operation: 'cancellation', status: 'unconfirmed' },
    ]);
    assert.deepEqual(app.histories().map(({ status, rejectionReason, timedOut }) => [status, rejectionReason, timedOut]),
      Array.from({ length: 3 }, () => ['unconfirmed', undefined, undefined]));
  });
}
