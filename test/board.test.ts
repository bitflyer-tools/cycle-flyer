import {VNode} from "@cycle/dom";
import {deepStrictEqual} from "node:assert/strict";
import {test} from "node:test";
import Stream from "xstream";
import {State} from "../src/components/trade/board";
import {model} from "../src/components/trade/board/model";
import {view} from "../src/components/trade/board/view";
import {Board} from "../src/models/board";
import {Position} from "../src/models/position";
import {StopOrder} from "../src/models/stopOrder";

test("renders a spread only when both sides have a quote", () => {
    const ask = { price: 110, size: 1 };
    const bid = { price: 100, size: 1 };
    const cases = [
        { asks: [], bids: [], spread: undefined, displayedSpread: "—" },
        { asks: [], bids: [bid], spread: undefined, displayedSpread: "—" },
        { asks: [ask], bids: [], spread: undefined, displayedSpread: "—" },
        { asks: [ask], bids: [bid], spread: 10, displayedSpread: "10" },
        { asks: [bid], bids: [bid], spread: 0, displayedSpread: "0" },
    ];

    cases.forEach(({ asks, bids, spread, displayedSpread }) => {
        const board = new Board({ asks, bids });
        deepStrictEqual(board.spread(), spread);
        const renderedSpreads: Array<string | undefined> = [];
        view(Stream.of({ ...boardState(), board, groupedSize: 100 })).addListener({
            next: (rendered) => {
                const [header] = rendered.children as VNode[];
                const spreadNode = (header.children as VNode[]).find((node) => node.sel === "span.spread");
                renderedSpreads.push(spreadNode?.text);
            },
        });
        deepStrictEqual(renderedSpreads, [displayedSpread]);
    });
});

test("renders the final grouping and price rows after two Group + clicks", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const plus$ = Stream.create<null>();
    const reducers$ = model({
        onClickAsk$: Stream.never(),
        onClickBid$: Stream.never(),
        onClickGroupSizePlusButton$: plus$,
        onClickGroupSizeMinusButton$: Stream.never(),
        onGroupSizeLoaded$: Stream.never(),
    }, Stream.never());
    const state$ = reducers$.fold((state, reducer) => reducer(state)!, { ...boardState(), groupedSize: 1 }).drop(1);
    const rendered: VNode[] = [];
    const subscription = view(state$).subscribe({ next: (board) => rendered.push(board) });

    plus$.shamefullySendNext(null);
    plus$.shamefullySendNext(null);
    context.mock.timers.tick(99);
    deepStrictEqual(rendered.map(groupingAndPrices), [["1", [105, 115], [105, 95]]]);
    context.mock.timers.tick(1);
    deepStrictEqual(rendered.map(groupingAndPrices), [
        ["1", [105, 115], [105, 95]],
        ["100", [200], [100, 0]],
    ]);
    context.mock.timers.tick(100);
    deepStrictEqual(rendered.length, 2);
    subscription.unsubscribe();
    context.mock.timers.tick(0);
});

test("renders summed active and stop markers on their display sides", () => {
    const state = boardState();
    const orders = [
        { side: "SELL", price: 101, size: 0.5 },
        { side: "SELL", price: 109, size: 0.25 },
        { side: "BUY", price: 101, size: 1 },
        { side: "BUY", price: 109, size: 2 },
    ];
    const stopOrders = [
        { side: "BUY", price: 111, size: 4 },
        { side: "BUY", price: 119, size: 8 },
        { side: "SELL", price: 91, size: 16 },
        { side: "SELL", price: 99, size: 32 },
        { side: "BUY", price: 300, size: 64 },
    ].map((order) => new StopOrder(order));

    view(Stream.of({ ...state, orders, stopOrders })).addListener({
        next: (board) => deepStrictEqual(markers(board), [
            ["div.ask", 110, [["span.my-order", "0.75"]]],
            ["div.ask", 120, [["span.my-stop-order", "12"]]],
            ["div.bid", 100, [["span.my-order", "3"]]],
            ["div.bid", 90, [["span.my-stop-order", "48"]]],
        ]),
    });
});

test("renders stops at 125 on the visible rows with grouping of 50", () => {
    const board = new Board({ asks: [{ price: 125, size: 1 }], bids: [{ price: 124, size: 1 }] });
    const stopOrders = [
        new StopOrder({ side: "BUY", price: 125, size: 2 }),
        new StopOrder({ side: "SELL", price: 125, size: 3 }),
    ];

    view(Stream.of({ ...boardState(), board, groupedSize: 50, stopOrders })).addListener({
        next: (rendered) => deepStrictEqual(markers(rendered), [
            ["div.ask", 150, [["span.my-stop-order", "2"]]],
            ["div.bid", 100, [["span.my-stop-order", "3"]]],
        ]),
    });
});

test("reuses marker totals until their order list or group size changes", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const reads = { active: 0, stop: 0 };
    const orders = [{
        side: "SELL",
        get price() {
            reads.active++;
            return 105;
        },
        size: 1,
    }];
    const stop = new StopOrder({ side: "BUY", price: 115, size: 2 });
    Object.defineProperty(stop, "price", {
        get: () => {
            reads.stop++;
            return 115;
        },
    });
    const state = { ...boardState(), orders, stopOrders: [stop] };
    const state$ = Stream.create<State>();
    const rendered: VNode[] = [];
    view(state$).addListener({ next: (board) => rendered.push(board) });

    state$.shamefullySendNext(state);
    deepStrictEqual(reads, { active: 1, stop: 1 });
    context.mock.timers.tick(100);
    const snapshot = { ...state, board: boardState().board };
    state$.shamefullySendNext(snapshot);
    deepStrictEqual(reads, { active: 1, stop: 1 });
    context.mock.timers.tick(100);
    const updatedOrders = { ...snapshot, orders: [...orders] };
    state$.shamefullySendNext(updatedOrders);
    deepStrictEqual(reads, { active: 2, stop: 1 });
    context.mock.timers.tick(100);
    const updatedStops = { ...updatedOrders, stopOrders: [...state.stopOrders] };
    state$.shamefullySendNext(updatedStops);
    deepStrictEqual(reads, { active: 2, stop: 2 });
    context.mock.timers.tick(100);
    state$.shamefullySendNext({ ...updatedStops, groupedSize: 5 });
    deepStrictEqual(reads, { active: 3, stop: 3 });
    deepStrictEqual(rendered.length, 3);
    deepStrictEqual(markers(rendered[2])[0], ["div.ask", 105, [["span.my-order", "1"]]]);
    state$.shamefullySendComplete();
});

test("unrelated Trade updates skip board rendering and do not start a throttle window", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const state = boardState();
    const state$ = Stream.create<State>();
    const rendered: VNode[] = [];
    view(state$).addListener({ next: (board) => rendered.push(board) });

    state$.shamefullySendNext(state);
    for (const currentPrice of [106, 107, 108]) {
        const tradeState = { ...state, currentPrice, executionsComponentState: { loading: true } };
        state$.shamefullySendNext(tradeState);
        context.mock.timers.tick(100);
        const loaded = { ...tradeState, executionsComponentState: { loading: false } };
        state$.shamefullySendNext(loaded);
        deepStrictEqual(rendered.length, 1);
    }

    state.board.merge([{ price: 125, size: 1 }], []);
    state$.shamefullySendNext({ ...state, boardRevision: 1 });
    deepStrictEqual(rendered.map(groupingAndPrices), [
        ["10", [110, 120], [100, 90]],
        ["10", [110, 120, 130], [100, 90]],
    ]);
    state$.shamefullySendComplete();
});

test("renders replacement boards at the same revision and updates each marker type", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const state$ = Stream.create<State>();
    const rendered: VNode[] = [];
    view(state$).addListener({ next: (board) => rendered.push(board) });

    const state = { ...boardState(), boardRevision: 1 };
    const snapshot = { ...state, board: new Board({ asks: [{ price: 105, size: 2 }], bids: [] }) };
    const active = { ...snapshot, orders: [{ side: "SELL", price: 105, size: 1 }] };
    const stopped = { ...active, stopOrders: [new StopOrder({ side: "BUY", price: 105, size: 2 })] };
    const positioned = { ...stopped, position: new Position([{ side: "SELL", price: 105, size: 3 }]) };
    const sameBucket = { ...positioned, position: new Position([{ side: "SELL", price: 106, size: 4 }]) };

    for (const update of [state, snapshot, active, stopped, positioned, sameBucket]) {
        state$.shamefullySendNext(update);
        context.mock.timers.tick(100);
    }
    deepStrictEqual(rendered.length, 5);
    deepStrictEqual(groupingAndPrices(rendered[1]), ["10", [110], []]);
    deepStrictEqual(markers(rendered[2]), [["div.ask", 110, [["span.my-order", "1"]]]]);
    deepStrictEqual(markers(rendered[3]), [["div.ask", 110, [["span.my-order", "1"], ["span.my-stop-order", "2"]]]]);
    deepStrictEqual(positionMarkers(rendered[4]), [["div.ask", 110]]);
    state$.shamefullySendComplete();
});

test("renders the position marker on only the matching side when both sides share the bucket", () => {
    const board = new Board({
        asks: [{ price: 9999500, size: 1 }, { price: 10000100, size: 1 }],
        bids: [{ price: 10000000, size: 1 }],
    });
    const state = { ...boardState(), board, groupedSize: 1000 };

    const long = new Position([{ side: "BUY", price: 10000000, size: 1 }]);
    view(Stream.of({ ...state, position: long })).addListener({
        next: (rendered) => deepStrictEqual(positionMarkers(rendered), [
            ["div.bid", 10000000],
        ]),
    });

    const short = new Position([{ side: "SELL", price: 10000000, size: 1 }]);
    view(Stream.of({ ...state, position: short })).addListener({
        next: (rendered) => deepStrictEqual(positionMarkers(rendered), [
            ["div.ask", 10000000],
        ]),
    });
});

function groupingAndPrices(board: VNode) {
    const [header, asks, bids] = board.children as VNode[];
    const grouping = (header.children as VNode[]).find((child) => child.sel === "span.grouped-size");
    const prices = (side: VNode) => (side.children as VNode[]).map((row) => row.data?.dataset?.price);
    return [grouping?.text, prices(asks), prices(bids)];
}

function boardState(): State {
    return {
        board: new Board({
            asks: [{ price: 105, size: 1 }, { price: 115, size: 1 }],
            bids: [{ price: 105, size: 1 }, { price: 95, size: 1 }],
        }),
        currentPrice: 0,
        groupedSize: 10,
        orders: [],
        position: new Position([]),
        price: 0,
        stopOrders: [],
    };
}

function markers(board: VNode) {
    const [, asks, bids] = board.children as VNode[];
    return (asks.children as VNode[]).concat(bids.children as VNode[]).map((row) => [
        row.sel,
        row.data?.dataset?.price,
        (row.children as VNode[])
            .filter((child) => child?.sel === "span.my-order" || child?.sel === "span.my-stop-order")
            .map((child) => [child.sel, child.text]),
    ]);
}

function positionMarkers(board: VNode) {
    const [, asks, bids] = board.children as VNode[];
    return (asks.children as VNode[]).concat(bids.children as VNode[])
        .filter((row) => (row.children as VNode[]).some((child) => child?.sel === "span.my-position"))
        .map((row) => [row.sel, row.data?.dataset?.price]);
}
