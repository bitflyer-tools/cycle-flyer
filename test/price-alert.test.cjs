const assert = require("node:assert/strict");
const {test} = require("node:test");
const {mockDOMSource} = require("@cycle/dom");
const {MainHTTPSource} = require("@cycle/http/lib/cjs/MainHTTPSource");
const {StateSource} = require("@cycle/state");
const {routerify} = require("cyclic-router");
const switchPath = require("switch-path").default;
const Stream = require("xstream").default;
const {Root} = require("../src/components");
const {parsePriceAlertLevel} = require("../src/components/trade/priceAlert");
const {view} = require("../src/components/trade/summary/view");
const {Position} = require("../src/models/position");

function setup(t) {
    const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {} });
    t.after(() => {
        if (storageDescriptor) {
            Object.defineProperty(globalThis, "localStorage", storageDescriptor);
        } else {
            Reflect.deleteProperty(globalThis, "localStorage");
        }
    });
    const submit$ = Stream.create();
    const dismiss$ = Stream.create();
    const executionBatch$ = Stream.create();
    const connected$ = Stream.createWithMemory();
    connected$.shamefullySendNext(true);
    const history$ = Stream.createWithMemory();
    history$.shamefullySendNext({ pathname: "/" });
    const state$ = Stream.createWithMemory();
    const summaryEvents = {
        ".price-alert-form": { submit: submit$ },
        ".dismiss-price-alert": { click: dismiss$ },
    };
    const sinks = routerify(Root, switchPath)({
        DOM: mockDOMSource({ ".___trade": new Proxy({}, {
            get: (_, selector) => typeof selector === "string" && selector.startsWith(".___cycle")
                ? summaryEvents
                : undefined,
        }) }),
        HTTP: new MainHTTPSource(Stream.never(), "HTTP"),
        history: history$,
        socket: {
            board$: Stream.never(),
            childOrderEvent$: Stream.never(),
            connected$,
            executionBatch$,
            parentOrderEvent$: Stream.never(),
            reconnect$: Stream.never(),
        },
        state: new StateSource(state$, "state"),
        storage: { local: { getItem: () => Stream.of("0.01") } },
    });
    let state;
    const sounds = [];
    const notifications = [];
    const subscriptions = [
        sinks.state.subscribe({ next: (reduce) => {
            state = reduce(state);
            state$.shamefullySendNext(state);
        } }),
        sinks.sound.subscribe({ next: (sound) => sounds.push(sound) }),
        sinks.notification.subscribe({ next: (notification) => notifications.push(notification) }),
    ];
    t.after(() => subscriptions.forEach((subscription) => subscription.unsubscribe()));

    return {
        get currentPrice() { return state.trade.currentPrice; },
        get alert() { return state.trade.summaryComponentState.priceAlert; },
        get summary() { return state.trade.summaryComponentState; },
        connect: (connected) => connected$.shamefullySendNext(connected),
        dismiss: () => dismiss$.shamefullySendNext({}),
        execute: (...prices) => executionBatch$.shamefullySendNext(prices.map((price) => ({ price, side: "BUY" }))),
        navigate: (pathname) => history$.shamefullySendNext({ pathname }),
        notifications,
        set: (threshold, direction) => submit$.shamefullySendNext({ target: { elements: {
            namedItem: (name) => name === "threshold" ? { valueAsNumber: threshold } : { value: direction },
        } } }),
        sounds,
    };
}

test("alert levels require a positive whole JPY amount and a crossing direction", () => {
    for (const threshold of [0, -1, 99.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal(parsePriceAlertLevel(threshold, "up"), null);
    }
    assert.equal(parsePriceAlertLevel(100, ""), null);
    assert.deepEqual(parsePriceAlertLevel(100, "up"), { threshold: 100, direction: "up" });
});

test("the summary renders alert setup and dismissal at an unchanged price", () => {
    const initialState = {
        collateral: 0,
        currentPrice: 99,
        histories: [],
        marketState: {},
        position: new Position([]),
        priceAlert: null,
    };
    const activeState = {
        ...initialState,
        priceAlert: { threshold: 100, direction: "up", status: "active" },
    };
    const controls = [];

    view(Stream.of(initialState, activeState, { ...activeState }, initialState)).addListener({
        next: (summary) => {
            const alert = summary.children.find((child) => child.sel === "div.price-alert");
            controls.push(alert.children[1].sel);
        },
    });

    assert.deepEqual(controls, ["form.price-alert-form", "button.dismiss-price-alert", "form.price-alert-form"]);
});

test("an upward touch disarms the alert and emits one sound", (t) => {
    const trade = setup(t);
    trade.execute(99);
    trade.set(100, "up");
    trade.set(110, "up");
    assert.deepEqual(trade.alert, { threshold: 100, direction: "up", status: "active" });

    trade.execute(100, 99);
    assert.equal(trade.currentPrice, 99);
    const triggered = trade.alert;
    assert.equal(triggered.status, "triggered");
    assert.equal(triggered.price, 100);
    assert.ok(Number.isFinite(triggered.time.getTime()));

    [101, 100, 99, 100].forEach(trade.execute);
    assert.equal(trade.alert, triggered);
    assert.deepEqual(trade.sounds, ["price-alert"]);
    assert.deepEqual(trade.notifications, ["price-alert"]);
});

test("a downward alert ignores the first execution and the opposite crossing", (t) => {
    const trade = setup(t);
    trade.set(100, "down");
    trade.execute(99);
    trade.execute(101);
    assert.equal(trade.alert.status, "active");

    trade.execute(98);
    assert.equal(trade.alert.price, 98);
    assert.deepEqual(trade.sounds, ["price-alert"]);
    assert.deepEqual(trade.notifications, ["price-alert"]);

    trade.set(97, "down");
    trade.dismiss();
    trade.execute(97);
    assert.equal(trade.alert, null);
    assert.deepEqual(trade.sounds, ["price-alert"]);
    assert.deepEqual(trade.notifications, ["price-alert"]);
});

test("a feed disconnect resets the execution baseline and keeps the alert armed", (t) => {
    const trade = setup(t);
    trade.execute(10_000_000);
    trade.set(10_100_000, "up");
    const armed = trade.alert;

    trade.connect(false);
    assert.equal(trade.currentPrice, null);
    assert.equal(trade.alert, armed);

    trade.connect(true);
    trade.execute(10_200_000);
    assert.equal(trade.currentPrice, 10_200_000);
    assert.equal(trade.alert, armed);
    assert.deepEqual(trade.sounds, []);
    assert.deepEqual(trade.notifications, []);

    trade.execute(10_000_000);
    assert.equal(trade.alert, armed);
    trade.execute(10_100_000);
    const triggered = trade.alert;
    assert.equal(triggered.status, "triggered");
    assert.equal(triggered.price, 10_100_000);

    trade.execute(10_000_000, 10_200_000);
    assert.equal(trade.alert, triggered);
    assert.deepEqual(trade.sounds, ["price-alert"]);
    assert.deepEqual(trade.notifications, ["price-alert"]);
});

test("a non-crossing batch reuses the summary state object", (t) => {
    const trade = setup(t);
    trade.execute(99);
    trade.set(100, "up");
    const summaryBefore = trade.summary;

    trade.execute(50, 60, 70);
    assert.equal(trade.summary, summaryBefore);
    assert.equal(trade.alert.status, "active");
});

test("an invalid price in a batch breaks the crossing sequence", (t) => {
    const trade = setup(t);
    trade.set(100, "down");
    trade.execute(101);
    assert.equal(trade.alert.status, "active");

    trade.execute(0, 98);
    assert.equal(trade.alert.status, "active");
    assert.equal(trade.currentPrice, 98);

    trade.execute(102);
    trade.execute(98);
    assert.equal(trade.alert.status, "triggered");
    assert.equal(trade.alert.price, 98);
});

test("leaving Trade clears the alert and the crossing baseline on return", (t) => {
    const trade = setup(t);
    trade.execute(99);
    trade.set(100, "up");
    trade.navigate("/setting");
    trade.execute(101);
    trade.navigate("/");
    assert.equal(trade.alert, null);

    trade.set(100, "up");
    trade.execute(101);
    assert.equal(trade.alert.status, "active");
    assert.deepEqual(trade.sounds, []);

    trade.execute(99);
    trade.execute(101);
    assert.equal(trade.alert.status, "triggered");
    trade.navigate("/setting");
    trade.navigate("/");
    assert.equal(trade.alert, null);
    assert.deepEqual(trade.sounds, ["price-alert"]);
    assert.deepEqual(trade.notifications, ["price-alert"]);
});
