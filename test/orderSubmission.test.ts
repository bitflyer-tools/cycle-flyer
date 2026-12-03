import {mockDOMSource, VNode} from "@cycle/dom";
import {RequestInput, RequestOptions, Response, ResponseStream} from "@cycle/http";
import {MainHTTPSource} from "@cycle/http/lib/cjs/MainHTTPSource";
import {StateSource} from "@cycle/state";
import {StorageRequest} from "@cycle/storage";
import {routerify} from "cyclic-router";
import {deepEqual, doesNotMatch, equal, match, ok} from "node:assert/strict";
import {EventEmitter, once} from "node:events";
import {createServer} from "node:http";
import {test, TestContext} from "node:test";
import {setImmediate as flush, setTimeout as delay} from "node:timers/promises";
import switchPath from "switch-path";
import Stream, {MemoryStream} from "xstream";
import {Sound} from "../src/drivers/soundDriver";
import {Root, Sinks, Sources} from "../src/components";
import {parentOrderDetailBatchMs} from "../src/components/trade/parentOrderDetails";
import {State as TradeState} from "../src/components/trade";
import {groupSizeStorageKey} from "../src/components/trade/board/intent";
import {marketFillRefreshMs} from "../src/components/trade/order/marketFillPreview";
import {twapStorageKeys} from "../src/components/trade/order/twapIntent";
import {stopSection} from "../src/components/trade/order/stopView";
import {storageKeys} from "../src/components/trade/order/intent";
import {clearParentOrdersCategory} from "../src/components/trade/order/request";
import {BoardLevels} from "../src/models/board";
import {Execution} from "../src/models/execution";
import {AccountType, accountTypeStorageKey} from "../src/models/order";
import {HISTORY_LIMIT} from "../src/models/orderHistory";
import type {State as SummaryState} from "../src/components/trade/summary";
import {view as summaryView} from "../src/components/trade/summary/view";
import {currentCredentialVersion, saveCredentials} from "../src/credentials";
import {AccountRequest, authorizeRequest, makeHTTPDriver, makeSignedHTTPDriver, unsignedRequests$} from "../src/drivers/httpDriver";
import {cancelOrders, getParentOrders, limitOrder, parentOrdersPageSize, stopOrder, twapSliceOrder} from "../src/http";
import {flattenStopOrders} from "../src/models/parentStopOrders";

test("saves only changed order form settings", (t) => {
    const order = setup(t, "10000");
    const writes: StorageRequest[] = [];
    const subscription = order.storage.subscribe({ next: (request) => writes.push(request) });
    t.after(() => subscription.unsubscribe());

    equal(writes.length, 0);
    order.enterPrice("101000");
    equal(writes.length, 0);

    order.enterSize("0.05");
    order.enterSetting("price-width", "12000");
    order.enterSetting("ratio", "60");
    order.enterSetting("twap-slices", "4");
    order.enterSetting("twap-interval", "2");
    order.enterSize("0.050");
    order.enterSetting("twap-interval", "2");

    deepEqual(writes, [
        { key: "order-size", value: "0.05" },
        { key: "ifdoco-price-width", value: "12000" },
        { key: "ifdoco-ratio", value: "60" },
        { key: "twap-slices", value: "4" },
        { key: "twap-interval", value: "2" },
    ]);
});

test("shows a signing error for a market order without credentials and clears it on retry", async (t) => {
    const order = setup(t);
    await saveCredentials(null);
    order.buy("market");
    equal(order.state.isOrdering, true);

    await rejectUnsigned(order.requests[0]);
    equal(order.state.isOrdering, false);
    equal(order.signingAlert?.text, "Could not sign the order. Check your bitFlyer credentials in Settings.");

    order.buy("market");
    equal(order.requests.length, 2);
    equal(order.signingAlert, undefined);
});

test("shows a clear-orders signing error after returning from Settings", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getorders", category: "orders", _namespace: ["trade"] })
        .succeed([{ side: "BUY", size: 0.1, price: 100 }]);
    order.clearOrders();
    equal(order.requests[0].category, "cancel-orders");
    equal(order.state.isOrdering, true);
    order.navigate("/setting");

    await rejectUnsigned({ ...order.requests[0], send: {} });
    order.respondTo(order.clearLists[0]).succeed([]);
    order.navigate("/");
    equal(order.state.isOrdering, false);
    equal(order.signingAlert?.text,
        "Could not sign the request to clear orders. Check your bitFlyer credentials in Settings.");
});

test("releases market order clicks on each Trade exit and settles submitted orders in Settings", async (t) => {
    const order = setup(t, "0.01", { apis: [] });
    for (let roundTrip = 0; roundTrip < 3; roundTrip++) {
        const stopped = order.waitForMarketBuyStop();
        order.navigate("/setting");
        await stopped;
        order.navigate("/");
    }

    order.buy("market");
    deepEqual(order.requests.map(({ category }) => category), ["market-order"]);
    const pending = order.respondTo(order.requests[0]);
    order.navigate("/setting");
    pending.succeed();
    deepEqual(order.histories.map(({ status }) => status), ["success"]);
    deepEqual(order.sounds, ["success"]);
});

for (const type of ["stop", "ifdoco"] as const) {
    for (const side of ["buy", "sell"] as const) {
        test(`enforces the BTC-CFD minimum for ${type} ${side} orders`, (t) => {
            const order = setup(t, "10000");
            const section = type === "ifdoco" ? "ranged-ifdoco" : type;
            const submit = side === "buy" ? () => order.buy(type)
                : type === "stop" ? order.sellStop : order.sellIFDOCO;
            order.enterTriggerPrice(side === "buy" ? "11000000" : "9000000");
            order.enterSize("0.0009");
            equal(order.orderDisabled(section, side), true);
            submit();
            deepEqual(order.requests, [] as RequestOptions[]);

            order.enterSize("0.001");
            equal(order.orderDisabled(section, side), false);
            submit();
            deepEqual(order.requests.map(({ category }) => category), [`${type}-order`]);
            const payload = JSON.parse(order.requests[0].send as string);
            deepEqual(payload.parameters.map(({ size }: { size: number }) => size),
                type === "stop" ? [0.001] : [0.001, 0.001, 0.001]);
        });
    }
}

for (const type of ["stop", "ifdoco"] as const) {
    for (const side of ["buy", "sell"] as const) {
        test(`enforces the BTC-CFD maximum for ${type} ${side} orders`, (t) => {
            const order = setup(t, "10000");
            const section = type === "ifdoco" ? "ranged-ifdoco" : type;
            const submit = side === "buy" ? () => order.buy(type)
                : type === "stop" ? order.sellStop : order.sellIFDOCO;
            order.enterTriggerPrice(side === "buy" ? "11000000" : "9000000");
            order.enterSize("10.00000001");
            equal(order.orderDisabled(section, side), true);
            submit();
            equal(order.requests.length, 0);

            order.enterSize("10");
            equal(order.orderDisabled(section, side), false);
            submit();
            deepEqual(order.requests.map(({ category }) => category), [`${type}-order`]);
            const payload = JSON.parse(order.requests[0].send as string);
            deepEqual(payload.parameters.map(({ size }: { size: number }) => size),
                type === "stop" ? [10] : [10, 10, 10]);
        });
    }
}

test("enforces bitFlyer's per-order maximum for market orders", (t) => {
    const order = setup(t);
    order.enterSize("41");
    equal(order.orderDisabled("market", "buy"), true);
    order.buy("market");
    equal(order.requests.length, 0);

    order.enterSize("10");
    equal(order.orderDisabled("market", "buy"), false);
    order.buy("market");
    equal(order.requests.length, 1);
    equal(JSON.parse(order.requests[0].send as string).size, 10);
});

test("blocks a one-slice TWAP above the per-order maximum", async (t) => {
    const order = setup(t, "0.01", { twapSlices: 1 });
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));

    order.enterSize("41");
    equal(order.orderDisabled("twap", "buy"), true);
    order.buyTWAP();
    equal(order.requests.length, 0);
});

test("schedules a TWAP whose total exceeds the per-order maximum when every slice is within range", async (t) => {
    const order = setup(t, "0.01", { twapSlices: 3 });
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));

    order.enterSize("21");
    equal(order.orderDisabled("twap", "buy"), false);
    order.buyTWAP();
    equal(order.requests.length, 1);
    equal(JSON.parse(order.requests[0].send as string).size, 7);
});

test("blocks both IFDOCO sides until the first public execution arrives", (t) => {
    const order = setup(t, "10000", { initialPrice: null });
    order.buy("ifdoco");
    order.sellIFDOCO();
    deepEqual(order.requests, [] as RequestOptions[]);
    equal(order.state.isOrdering, false);

    order.publishExecution(10000000);
    order.buy("ifdoco");
    equal(order.requests[0]?.category, "ifdoco-order");
    order.respondTo(order.requests[0]).succeed();
    order.sellIFDOCO();
    deepEqual(order.requests.map(({ category }) => category), ["ifdoco-order", "ifdoco-order"]);
});

test("blocks both stop sides for invalid triggers or a missing market price", (t) => {
    const order = setup(t, "0.01", { initialPrice: null });
    const assertBothBlocked = () => {
        const section = stopSection(order.state);
        const [, buttons] = section.children as VNode[];
        const [, sell, buy] = buttons.children as VNode[];
        equal(sell.data?.attrs?.disabled, true);
        equal(buy.data?.attrs?.disabled, true);
        order.buy("stop");
        order.sellStop();
        deepEqual(order.requests, []);
    };

    assertBothBlocked();
    order.publishExecution(100000);
    for (const value of ["Infinity", "-Infinity", "invalid", "0", "-1", "100000"]) {
        order.enterTriggerPrice(value);
        assertBothBlocked();
    }
});

test("requires a fresh price for Stop and Ranged IFDOCO after returning to Trade", async (t) => {
    const order = setup(t, "10000", { initialPrice: 1_000_000 });
    const assertBlocked = () => {
        deepEqual(order.disabledSides("stop"), [true, true]);
        deepEqual(order.disabledSides("ranged-ifdoco"), [true, true]);
        order.buy("stop");
        order.sellStop();
        order.buy("ifdoco");
        order.sellIFDOCO();
        deepEqual(order.requests, []);
    };

    order.enterTriggerPrice("1050000");
    deepEqual(order.disabledSides("stop"), [true, false]);
    deepEqual(order.disabledSides("ranged-ifdoco"), [false, false]);

    order.navigate("/setting");
    await flush();
    order.publishExecution(1_100_000);
    order.navigate("/");
    await flush();
    assertBlocked();

    order.publishExecution(0);
    assertBlocked();

    order.publishExecution(1_100_000);
    deepEqual(order.disabledSides("stop"), [false, true]);
    deepEqual(order.disabledSides("ranged-ifdoco"), [false, false]);
    order.buy("stop");
    deepEqual(order.requests, [] as RequestOptions[]);

    order.buy("ifdoco");
    const [, profit, loss] = JSON.parse(order.requests[0].send as string).parameters;
    equal(profit.price, 1_100_001);
    equal(loss.trigger_price, 1_090_001);
    order.respondTo(order.requests[0]).succeed();

    order.enterTriggerPrice("1150000");
    deepEqual(order.disabledSides("stop"), [true, false]);
    order.buy("stop");
    deepEqual(order.requests.map(({ category }) => category), ["ifdoco-order", "stop-order"]);
});

test("requires a fresh execution after the market feed disconnects", (t) => {
    const order = setup(t, "10000");
    order.enterTriggerPrice("10100000");
    equal(order.summaryPrice, (10_000_000).toLocaleString());
    deepEqual(order.disabledSides("stop"), [true, false]);
    deepEqual(order.disabledSides("ranged-ifdoco"), [false, false]);

    const assertPending = () => {
        equal(order.summaryPrice, "Pending");
        deepEqual(order.disabledSides("stop"), [true, true]);
        deepEqual(order.disabledSides("ranged-ifdoco"), [true, true]);
        order.buy("stop");
        order.sellStop();
        order.buy("ifdoco");
        order.sellIFDOCO();
        deepEqual(order.requests, []);
    };

    order.setConnected(false);
    assertPending();
    order.setConnected(true);
    assertPending();
    order.publishExecution(0);
    assertPending();

    order.publishExecution(10_200_000);
    equal(order.summaryPrice, (10_200_000).toLocaleString());
    deepEqual(order.disabledSides("stop"), [false, true]);
    deepEqual(order.disabledSides("ranged-ifdoco"), [false, false]);
    order.buy("stop");
    deepEqual(order.requests, [] as RequestOptions[]);

    order.buy("ifdoco");
    const [, profit, loss] = JSON.parse(order.requests[0].send as string).parameters;
    equal(profit.price, 10_200_001);
    equal(loss.trigger_price, 10_190_001);
});

test("submits only the stop side matching the trigger direction and preserves the trigger price", (t) => {
    const order = setup(t, "0.01", { initialPrice: 100000 });
    order.enterTriggerPrice("110000.25");
    order.sellStop();
    deepEqual(order.requests, []);
    order.buy("stop");
    order.respondTo(order.requests[0]).succeed();

    order.enterTriggerPrice("90000.75");
    order.buy("stop");
    equal(order.requests.length, 1);
    order.sellStop();

    deepEqual(order.requests.map(({ category, send }) => {
        const [{ side, trigger_price }] = JSON.parse(send as string).parameters;
        return { category, side, trigger_price };
    }), [
        { category: "stop-order", side: "BUY", trigger_price: 110000.25 },
        { category: "stop-order", side: "SELL", trigger_price: 90000.75 },
    ]);
});

test("rejects invalid IFDOCO clicks without blocking the next market order", (t) => {
    const order = setup(t, "-10000");

    order.buy("ifdoco");
    order.sellIFDOCO();
    deepEqual(order.requests, []);
    equal(order.state.isOrdering, false);

    order.buy("market");
    deepEqual(order.requests.map(({ category }) => category), ["market-order"]);
    equal(order.state.isOrdering, true);
});

test("accepts a single IFDOCO submission until its delayed success", (t) => {
    const order = setup(t);

    order.buy("ifdoco");
    order.buy("ifdoco");
    order.sellIFDOCO();
    order.buy("market");

    deepEqual(order.requests.map(({ category }) => category), ["ifdoco-order"]);
    equal(order.state.isOrdering, true);
    deepEqual(order.sounds, []);

    const response = order.respondTo(order.requests[0]);
    response.progress();
    deepEqual(order.sounds, []);
    deepEqual(order.histories, []);
    response.succeed();
    equal(order.state.isOrdering, false);
    deepEqual(order.sounds, ["success"]);
    deepEqual(order.histories.map(({ status }) => status), ["success", "success", "success"]);

    order.sellIFDOCO();
    equal(order.requests.length, 2);
    equal(JSON.parse(order.requests[1].send as string).parameters[0].side, "SELL");
    const sellResponse = order.respondTo(order.requests[1]);
    order.respondTo(order.requests[0]).succeed();
    equal(order.state.isOrdering, true);

    sellResponse.succeed();
    equal(order.state.isOrdering, false);
    equal(order.histories.length, 9);
});

test("bounds the history when an IFDOCO result arrives in settings", (t) => {
    const order = setup(t);
    Array.from({ length: HISTORY_LIMIT }, (_, index) => {
        order.buy("market");
        order.respondTo(order.requests[index]).succeed();
    });
    const previous = order.histories;

    order.buy("ifdoco");
    order.navigate("/setting");
    order.respondTo(order.requests[HISTORY_LIMIT]).succeed();
    order.navigate("/");

    deepEqual(order.histories.slice(0, 3).map(({ name }) => name), ["Stop", "Limit", "Market"]);
    deepEqual(order.histories.slice(3), previous.slice(0, HISTORY_LIMIT - 3));
});

test("releases a failed IFDOCO and keeps a later market order locked through stale responses", (t) => {
    const order = setup(t);

    order.buy("ifdoco");
    order.respondTo(order.requests[0]).reject();
    equal(order.state.isOrdering, false);
    deepEqual(order.histories.map(({ status }) => status), ["failed", "failed", "failed"]);

    order.buy("market");
    const marketResponse = order.respondTo(order.requests[1]);
    const staleResponse = order.respondTo(order.requests[0]);
    staleResponse.succeed();
    equal(order.histories.length, 6);
    equal(order.state.isOrdering, true);
    order.buy("ifdoco");
    equal(order.requests.length, 2);

    marketResponse.succeed();
    equal(order.state.isOrdering, false);
    equal(order.histories[0].name, "Market");
    order.buy("ifdoco");
    equal(order.requests.length, 3);
});

const acceptanceId = "JRF20150707-050237-639234";

for (const outcome of ["succeed", "reject", "disconnect"] as const) {
    const status = { succeed: "success", reject: "failed", disconnect: "unconfirmed" }[outcome];
    const sound = outcome === "succeed" ? "success" : "failure";
    const expectedHistories = ["Stop", "Limit", "Market"].map((name) => ({ name, status }));

    test(`keeps IFDOCO pending after returning from settings until the original request settles (${outcome})`, (t) => {
        const order = setup(t);
        order.buy("ifdoco");
        const response = order.respondTo(order.requests[0]);

        order.navigate("/setting");
        order.navigate("/");
        order.publishExecution(10_000_000);
        equal(order.state.isOrdering, true);
        order.sellIFDOCO();
        equal(order.requests.length, 1);

        deepEqual(order.sounds, []);
        response[outcome]();
        deepEqual(order.sounds, [sound]);
        equal(order.state.isOrdering, false);
        deepEqual(order.histories.map(({ name, status }) => ({ name, status })), expectedHistories);
        order.sellIFDOCO();
        equal(order.requests.length, 2);
    });

    for (const [category, names] of [
        ["market", ["Market"]],
        ["limit", ["Limit"]],
        ["stop", ["Stop"]],
        ["ifdoco", ["Stop", "Limit", "Market"]],
    ] as const) {
        test(`records a pending ${category} order that settles in settings (${outcome})`, async (t) => {
            const order = setup(t);
            order.buy(category);
            deepEqual(order.requests.map(({ category }) => category), [`${category}-order`]);
            const response = order.respondTo(order.requests[0]);

            order.navigate("/setting");
            await flush();
            response.progress();
            deepEqual(order.sounds, []);
            deepEqual(order.histories, []);

            response[outcome]();
            deepEqual(order.sounds, [sound]);
            const histories = names.map((name) => ({ name, status }));
            deepEqual(order.histories.map(({ name, status }) => ({ name, status })), histories);

            order.navigate("/");
            await flush();
            deepEqual(order.sounds, [sound]);
            equal(order.state.isOrdering, false);
            deepEqual(order.histories.map(({ name, status }) => ({ name, status })), histories);
            if (category === "stop" || category === "ifdoco") order.publishExecution(10_000_000);
            order.buy(category);
            equal(order.requests.length, 2);
        });
    }
}

for (const [category, name, field, otherField] of [
    ["limit", "Limit", "child_order_acceptance_id", "parent_order_acceptance_id"],
    ["stop", "Stop", "parent_order_acceptance_id", "child_order_acceptance_id"],
] as const) {
    for (const [label, body] of [
        ["an empty body", ""],
        ["HTML", "<html>Bad gateway</html>"],
        ["malformed JSON", "{"],
        ["a missing ID", "{}"],
        ["a message without a negative status", JSON.stringify({ status: 0, error_message: "Not a rejection" })],
        ["the other endpoint's ID", JSON.stringify({ [otherField]: acceptanceId })],
        ["a blank ID", JSON.stringify({ [field]: "   " })],
        ["a numeric ID", JSON.stringify({ [field]: 42 })],
    ] as const) {
        test(`records an unconfirmed ${category} order after HTTP 200 with ${label}`, (t) => {
            const order = setup(t);
            order.buy(category);
            order.respondTo(order.requests[0]).respondOK(body);

            deepEqual(order.histories.map(({ name, status }) => [name, status]), [[name, "unconfirmed"]]);
            const [row] = order.historyRows;
            equal(findNode(row, "span.unconfirmed")?.text, "Unconfirmed");
            deepEqual(order.historyRows.map((row) => findNode(row, "span.rejection-reason")), [undefined]);
            deepEqual(order.sounds, ["failure"]);
            equal(order.state.isOrdering, false);
        });
    }

    test(`records a failed ${category} order after HTTP 200 with an explicit rejection`, (t) => {
        const order = setup(t);
        order.buy(category);
        order.respondTo(order.requests[0]).succeed({ status: -1, error_message: "Order rejected" });

        deepEqual(order.histories.map(({ name, status, rejectionReason }) => [name, status, rejectionReason]),
            [[name, "failed", "Order rejected"]]);
        const [row] = order.historyRows;
        equal(findNode(row, "span.failed")?.text, "✗");
        equal(findNode(row, "span.rejection-reason")?.text, "Order rejected");
        deepEqual(order.sounds, ["failure"]);
    });
}

const disconnectedOrders = [
    ["market", [["Market", "BUY / 0.03 / MARKET"]]],
    ["stop", [["Stop", "BUY / 0.03 / 11,000,000"]]],
    ["ifdoco", [
        ["Stop", "SELL / 0.03 / 9,999,999.99"],
        ["Limit", "SELL / 0.03 / 10,000,000"],
        ["Market", "BUY / 0.03 / MARKET"],
    ]],
] as const;

for (const [category, entries] of disconnectedOrders) {
    test(`${category} records an unconfirmed order after a disconnect and permits a later submission`, (t) => {
        const order = setup(t);
        order.buy(category);
        equal(order.state.isOrdering, true);
        order.respondTo(order.requests[0]).disconnect();
        equal(order.state.isOrdering, false);
        deepEqual(
            order.histories.map(({ name, description, status }) => [name, description, status]),
            entries.map((entry) => [...entry, "unconfirmed"]),
        );

        summaryView(Stream.of<SummaryState>({
            ...order.tradeState,
            priceAlert: order.tradeState.summaryComponentState!.priceAlert,
            collateral: 0,
            marketState: { health: "", state: "" },
        })).addListener({ next: (vnode) => match(JSON.stringify(vnode), /"text":"Unconfirmed"/) });

        order.buy(category);
        equal(order.requests.length, 2);
        order.respondTo(order.requests[1]).succeed();
        equal(order.state.isOrdering, false);
        deepEqual(order.histories.map(({ status }) => status), [
            ...entries.map(() => "success"),
            ...entries.map(() => "unconfirmed"),
        ]);
    });
}

for (const [category, entries] of disconnectedOrders) {
    test(`records an unconfirmed ${category} order when the HTTP connection drops`, { timeout: 5_000 }, async (t) => {
        const writes: string[] = [];
        const server = createServer((request, response) => {
            request.resume();
            const path = new URL(request.url!, "http://localhost").pathname;
            writes.push(`${request.method} ${path}`);
            if (writes.length > 1) {
                response.setHeader("Content-Type", "application/json");
                const field = category === "market" ? "child_order_acceptance_id" : "parent_order_acceptance_id";
                response.end(JSON.stringify({ [field]: acceptanceId }));
            }
        });
        t.after(() => {
            server.closeAllConnections();
            server.close();
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const { port } = server.address() as { port: number };
        const order = setup(t, "0.01", { writeOrigin: `http://127.0.0.1:${port}`, writeDeadline: 2_000, apis: [] });
        const endpoint = category === "market" ? "sendchildorder" : "sendparentorder";
        const expectedWrite = `POST /v1/me/${endpoint}`;

        const received = once(server, "request");
        order.buy(category);
        equal(order.state.isOrdering, true);
        const [request] = await received;
        request.socket.destroy();
        await order.waitForHistoryCount(entries.length);

        equal(order.state.isOrdering, false);
        deepEqual(writes, [expectedWrite]);
        deepEqual(order.sounds, ["failure"]);
        deepEqual(order.histories.map(({ name, description, status, timedOut }) => [name, description, status, timedOut]),
            entries.map((entry) => [...entry, "unconfirmed", undefined]));
        summaryView(Stream.of<SummaryState>({
            ...order.tradeState,
            priceAlert: order.tradeState.summaryComponentState!.priceAlert,
            collateral: 0,
            marketState: { health: "", state: "" },
        })).addListener({ next: (vnode) => match(JSON.stringify(vnode), /"text":"Unconfirmed"/) });

        order.buy(category);
        equal(order.state.isOrdering, true);
        await order.waitForHistoryCount(entries.length * 2);
        equal(order.state.isOrdering, false);
        deepEqual(writes, [expectedWrite, expectedWrite]);
        deepEqual(order.sounds, ["failure", "success"]);
        deepEqual(order.histories.map(({ status }) => status), [
            ...entries.map(() => "success"),
            ...entries.map(() => "unconfirmed"),
        ]);
    });
}

for (const [statusCode, expectedStatus] of [
    [400, "failed"], [200, "unconfirmed"], [408, "unconfirmed"], [504, "unconfirmed"],
] as const) {
    test(`records a malformed HTTP ${statusCode} order response as ${expectedStatus}`, { timeout: 5_000 }, async (t) => {
        const server = createServer((request, response) => {
            request.resume();
            response.writeHead(statusCode, { "Content-Type": "application/json" });
            response.end("{");
        });
        t.after(() => {
            server.closeAllConnections();
            server.close();
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const { port } = server.address() as { port: number };
        const order = setup(t, "0.01", { writeOrigin: `http://127.0.0.1:${port}`, writeDeadline: 2_000, apis: [] });

        order.buy("market");
        await order.waitForHistoryCount(1);

        equal(order.state.isOrdering, false);
        equal(order.requests.length, 1);
        deepEqual(order.sounds, ["failure"]);
        deepEqual(order.histories.map(({ name, status }) => [name, status]), [["Market", expectedStatus]]);
    });
}

for (const [category, name] of [["limit-order", "Limit"], ["cancel-orders", "Cancel"]] as const) {
    for (const [status, outcome] of [[400, "failed"], [408, "unconfirmed"], [504, "unconfirmed"]] as const) {
        test(`settles ${category} after HTTP ${status} as ${outcome}`, { timeout: 5_000 }, async (t) => {
            const methods: string[] = [];
            const server = createServer((request, response) => {
                methods.push(request.method!);
                request.resume();
                response.writeHead(status, { "Content-Type": "application/json" });
                response.end(JSON.stringify({ status: -1, error_message: "Order rejected" }));
            });
            t.after(() => {
                server.closeAllConnections();
                server.close();
            });
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
            const { port } = server.address() as { port: number };
            const order = setup(t, "0.01", { writeOrigin: `http://127.0.0.1:${port}`, apis: [] });

            if (category === "cancel-orders") {
                order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getorders", category: "orders", _namespace: ["trade"] })
                    .succeed([{ side: "BUY", size: 0.1, price: 100 }]);
                order.clearOrders();
                order.respondTo(order.clearLists[0]).succeed([]);
            } else {
                order.buy("limit");
            }
            equal(order.state.isOrdering, true);
            await order.waitForHistoryCount(1);

            equal(order.state.isOrdering, false);
            deepEqual(methods, ["POST"]);
            deepEqual(order.requests.map((request) => request.category), [category]);
            const rejectionReason = status === 400 ? "Order rejected" : undefined;
            deepEqual(order.histories.map(({ name, status, timedOut, rejectionReason }) =>
                [name, status, timedOut, rejectionReason]), [[name, outcome, undefined, rejectionReason]]);
        });
    }
}

test("routes account executions without changing session history or reviving stale responses", async (t) => {
    await saveCredentials({ key: "account-a", secret: "secret-a" });
    t.after(() => saveCredentials(null));
    const trade = setup(t);
    const page = [{
        id: 1, exec_date: "2025-03-22T09:57:40.397", side: "BUY", price: 12000000,
        size: 0.01, child_order_acceptance_id: "JRF20250322-095740-000001",
    }];
    equal(trade.requests.length, 0);
    trade.refreshExecutions();
    equal(trade.requests[0].category, "executions");
    trade.respondTo(trade.requests[0]).succeed(page);
    equal(trade.executions.rows[0].id, 1);
    deepEqual(trade.histories, []);

    trade.refreshExecutions();
    const pending = trade.respondTo(trade.requests[1]);
    trade.navigate("/setting");
    trade.navigate("/");
    pending.succeed(page);
    deepEqual(trade.executions.rows, [] as Execution[]);
    equal(trade.executions.loading, false);

    trade.refreshExecutions();
    const accountA = trade.requests.at(-1)!;
    trade.respondTo(accountA).succeed(page);
    equal(trade.executions.rows[0].id, 1);

    trade.navigate("/setting");
    await saveCredentials({ key: "account-b", secret: "secret-b" });
    deepEqual(trade.executions.rows, [] as Execution[]);
    trade.navigate("/");
    trade.refreshExecutions();
    const accountB = trade.requests.at(-1)!;
    trade.respondTo(accountA).succeed(page);
    deepEqual(trade.executions.rows, [] as Execution[]);
    equal(trade.executions.loading, true);
    trade.respondTo(accountB).succeed([{ ...page[0], id: 2 }]);
    equal(trade.executions.rows[0].id, 2);
});

test("records a rejected limit order and permits a retry", (t) => {
    const order = setup(t, "0.01", { apis: ["Date", "setInterval", "setTimeout"] });
    order.enterPrice("900");

    order.buy("limit");
    deepEqual(order.requests.map(({ category }) => category), ["limit-order"]);
    equal(order.state.isOrdering, true);

    order.respondTo(order.requests[0]).reject();
    equal(order.state.isOrdering, false);
    deepEqual(order.sounds, ["failure"]);
    deepEqual(order.histories, [{
        createdAt: new Date(1000),
        description: "BUY / 0.03 / 900",
        name: "Limit",
        status: "failed",
        rejectionReason: "Order rejected",
    }]);

    order.buy("limit");
    deepEqual(order.requests.map(({ category }) => category), ["limit-order", "limit-order"]);
    equal(order.state.isOrdering, true);
});

test("reports mixed Clear Orders results and stays locked until every request settles", async (t) => {
    const order = setup(t, "0.01", { apis: [] });
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getorders", category: "orders", _namespace: ["trade"] }).succeed([
        { price: 100, side: "BUY", outstanding_size: 0.01 },
    ]);
    order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getparentorders", category: "parent-orders", _namespace: ["trade"] }).succeed([
        { parent_order_id: "JCO-success" },
        { parent_order_id: "JCO-failure" },
    ]);
    order.parentDetails.forEach((request, id) => order.respondTo(request).succeed({
        parent_order_id: id,
        parameters: [{ condition_type: "STOP", trigger_price: id === "JCO-success" ? 200 : 300 }],
    }));
    await delay(parentOrderDetailBatchMs);

    order.clearOrders();
    order.clearOrders();
    equal(order.clearLists.length, 1);
    order.respondTo(order.clearLists[0]).succeed([
        { parent_order_id: "JCO-success" }, { parent_order_id: "JCO-failure" },
    ]);
    deepEqual(order.requests.map(({ category }) => category), [
        "cancel-orders", "cancel-parent-order", "cancel-parent-order",
    ]);
    equal(order.state.isOrdering, true);
    equal(order.tradeState.orders.length, 1);
    deepEqual(flattenStopOrders(order.tradeState.parentStopOrders).map(({ price }) => price), [200, 300]);

    order.respondTo(order.requests[2]).disconnect();
    equal(order.state.isOrdering, true);
    deepEqual(Object.keys(order.tradeState.parentStopOrders), ["JCO-success", "JCO-failure"]);
    order.respondTo(order.requests[1]).succeed();
    order.buy("market");
    equal(order.requests.length, 3);
    equal(order.state.isOrdering, true);
    deepEqual(Object.keys(order.tradeState.parentStopOrders), ["JCO-failure"]);

    order.respondTo(order.requests[0]).succeed();
    equal(order.state.isOrdering, false);
    deepEqual(order.tradeState.orders, []);
    deepEqual(flattenStopOrders(order.tradeState.parentStopOrders).map(({ price }) => price), [300]);
    deepEqual(order.histories.map(({ name, description, status }) => [name, description, status]), [
        ["Cancel", "All child orders", "success"],
        ["Cancel", "Parent order JCO-success", "success"],
        ["Cancel", "Parent order JCO-failure", "unconfirmed"],
    ]);
    deepEqual(order.sounds, ["failure", "success", "success"]);
    order.clearOrders();
    order.respondTo(order.clearLists[1]).succeed([{ parent_order_id: "JCO-failure" }]);
    deepEqual(order.requests.slice(3).map(({ category }) => category), ["cancel-orders", "cancel-parent-order"]);
    equal(JSON.parse(order.requests[4].send as string).parent_order_id, "JCO-failure");
});

for (const [outcome, status] of [
    ["succeed", "success"],
    ["reject", "failed"],
    ["disconnect", "unconfirmed"],
    [408, "unconfirmed"],
    [504, "unconfirmed"],
] as const) {
    test(`reconciles Clear Orders after it settles in Settings (${outcome})`, async (t) => {
        const order = setup(t, "0.01", { apis: [] });
        await saveCredentials({ key: "test-key", secret: "test-secret" });
        t.after(() => saveCredentials(null));
        const childOrders = [{ price: 100, side: "BUY", outstanding_size: 0.01 }];
        const parentOrders = [{ parent_order_id: "JCO-stop" }];
        order.respondTo(order.polls.find(({ category }) => category === "orders")!).succeed(childOrders);
        order.respondTo(order.polls.find(({ category }) => category === "parent-orders")!).succeed(parentOrders);
        order.respondTo(order.parentDetails.get("JCO-stop")!).succeed({
            parent_order_id: "JCO-stop",
            parameters: [{ condition_type: "STOP", trigger_price: 200 }],
        });
        await delay(parentOrderDetailBatchMs);
        equal(order.clearOrdersDisabled, false);

        order.clearOrders();
        deepEqual(order.requests.map(({ category }) => category), ["cancel-orders"]);
        const parentList = order.respondTo(order.clearLists[0]);
        order.navigate("/setting");
        await flush();
        parentList.succeed(parentOrders);
        deepEqual(order.requests.map(({ category }) => category), ["cancel-orders", "cancel-parent-order"]);
        const pending = order.requests.map((request) => order.respondTo(request));
        pending.forEach((response) => typeof outcome === "number" ? response.reject(outcome) : response[outcome]());

        const pollsBeforeReturn = order.polls.length;
        order.navigate("/");
        await flush();
        equal(order.polls.slice(pollsBeforeReturn).some(({ category }) => category === "orders"), true);
        const succeeded = outcome === "succeed";
        equal(order.requests.length, 2);
        equal(order.state.isOrdering, false);
        equal(order.clearOrdersDisabled, succeeded);
        deepEqual(order.tradeState.orders.map(({ price }) => price), succeeded ? [] : [100]);
        deepEqual(flattenStopOrders(order.tradeState.parentStopOrders).map(({ price }) => price),
            succeeded ? [] : [200]);
        deepEqual(order.histories.map(({ description, status }) => [description, status]), [
            ["Parent order JCO-stop", status], ["All child orders", status],
        ]);
        const reason = outcome === "reject" ? "Order rejected" : undefined;
        deepEqual(order.histories.map(({ rejectionReason }) => rejectionReason), [reason, reason]);
        deepEqual(order.historyRows.map((row) => findNode(row, "span.rejection-reason")?.text), [reason, reason]);
        if (outcome === "reject") {
            deepEqual(order.historyRows.map((row) => findNode(row, "span.failed")?.text), ["✗", "✗"]);
        }
        const sound = succeeded ? "success" : "failure";
        deepEqual(order.sounds, [sound, sound]);
    });
}

test("sets the limit price one group inside a clicked ask or bid", async (t) => {
    const order = setup(t);
    await Promise.resolve();
    order.respondTo(order.boardRequest!).succeed({
        asks: [{ price: 100251, size: 0.02 }],
        bids: [{ price: 99849, size: 0.02 }],
    });
    t.mock.timers.tick(100);

    order.clickBookRow("ask");
    equal(order.limitPrice, 100200);

    order.clickBookRow("bid");
    equal(order.limitPrice, 99900);
});

test("uses the displayed grouping for board clicks before and after a redraw", async (t) => {
    const order = setup(t, "0.01", { groupedSize: 50 });
    await Promise.resolve();
    order.respondTo(order.boardRequest!).succeed({
        asks: [{ price: 1100, size: 0.02 }],
        bids: [{ price: 900, size: 0.02 }],
    });
    t.mock.timers.tick(100);

    order.increaseBookGrouping();
    equal(order.tradeState.boardComponentState?.groupedSize, 100);
    order.clickBookRow("ask");
    equal(order.limitPrice, 1050);
    order.clickBookRow("bid");
    equal(order.limitPrice, 950);

    t.mock.timers.tick(100);
    order.clickBookRow("ask");
    equal(order.limitPrice, 1000);
    order.clickBookRow("bid");
    equal(order.limitPrice, 1000);
});

test("coalesces synchronized market depth scans and immediately refreshes on size or synchronization changes", async (t) => {
    await saveCredentials(null);
    const order = setup(t);
    order.enterSize("0.01");
    await Promise.resolve();
    equal(order.tradeState.boardComponentState?.groupedSize, 100);
    const boardResponse = order.respondTo(order.boardRequest!);

    order.updateBoard({ asks: [{ price: 110, size: 0.02 }], bids: [] });
    match(order.rendered(), /Order book unavailable/);
    doesNotMatch(order.rendered(), /110 JPY/);

    boardResponse.succeed({
        asks: [{ price: 100, size: 0.01 }],
        bids: [{ price: 90, size: 0.01 }, { price: 72, size: 0.02 }],
    });
    match(order.rendered(), /Live average fill estimates \(before fees\)/);
    match(order.rendered(), /100 JPY \(0.0000%\)/);
    match(order.rendered(), /90 JPY \(0.0000%\)/);
    t.mock.timers.tick(1);

    order.enterSize("0.02");
    match(order.rendered(), /105 JPY \(\+5.0000%\)/);
    match(order.rendered(), /81 JPY \(-10.0000%\)/);

    order.enterSize("0.1");
    match(order.rendered(), /Insufficient depth/);
    const { board } = order.tradeState.boardComponentState!;
    const scans = { asks: 0, bids: 0 };
    // Count preview scans independently of the order book's row grouping.
    t.mock.method(board, "groupedAsks", () => []);
    t.mock.method(board, "groupedBids", () => []);
    for (const side of ["asks", "bids"] as const) {
        Object.defineProperty(board[side], Symbol.iterator, {
            value() {
                scans[side]++;
                return Array.prototype[Symbol.iterator].call(this);
            },
        });
    }
    const updateDepth = (size: number) => order.updateBoard({
        asks: [{ price: 110, size }],
        bids: [{ price: 72, size }],
    });
    for (let index = 3; index <= 9; index++) {
        updateDepth(index / 100);
    }
    equal(order.tradeState.boardComponentState?.board, board);
    t.mock.timers.tick(marketFillRefreshMs - 1);
    deepEqual(scans, { asks: 0, bids: 0 });
    t.mock.timers.tick(1);
    deepEqual(scans, { asks: 1, bids: 1 });
    match(order.rendered(), /109 JPY \(\+9.0000%\)/);
    match(order.rendered(), /73.8 JPY \(-18.0000%\)/);

    order.enterPrice("120");
    t.mock.timers.tick(marketFillRefreshMs);
    deepEqual(scans, { asks: 1, bids: 1 });

    updateDepth(0.01);
    order.enterSize("0.02");
    deepEqual(scans, { asks: 2, bids: 2 });
    match(order.rendered(), /105 JPY \(\+5.0000%\)/);
    match(order.rendered(), /81 JPY \(-10.0000%\)/);
    t.mock.timers.tick(marketFillRefreshMs);
    deepEqual(scans, { asks: 2, bids: 2 });

    updateDepth(0.02);
    order.setConnected(false);
    match(order.rendered(), /Order book unavailable/);
    doesNotMatch(order.rendered(), /105 JPY|81 JPY/);
    t.mock.timers.tick(marketFillRefreshMs);
    deepEqual(scans, { asks: 2, bids: 2 });

    order.enterSize("0");
    doesNotMatch(order.rendered(), /market-fill-preview/);
    deepEqual(order.requests, []);
});

test("refreshes market fill estimates after execution pruning and snapshot replacement", async (t) => {
    const order = setup(t);
    order.enterSize("0.01");
    await Promise.resolve();
    order.respondTo(order.boardRequest!).succeed({
        asks: [{ price: 100, size: 0.01 }, { price: 110, size: 0.01 }],
        bids: [],
    });
    match(order.rendered(), /100 JPY \(0.0000%\)/);
    t.mock.timers.tick(1);

    order.publishExecution(110);
    match(order.rendered(), /100 JPY \(0.0000%\)/);
    t.mock.timers.tick(marketFillRefreshMs);
    match(order.rendered(), /110 JPY \(0.0000%\)/);

    t.mock.timers.tick(15_000);
    order.respondTo(order.boardRequest!).succeed({ asks: [{ price: 120, size: 0.01 }], bids: [] });
    match(order.rendered(), /110 JPY \(0.0000%\)/);
    t.mock.timers.tick(marketFillRefreshMs);
    match(order.rendered(), /120 JPY \(0.0000%\)/);
});

test("updates the trade price without scheduling a fill estimate at the best ask", async (t) => {
    const order = setup(t);
    order.enterSize("0.01");
    await Promise.resolve();
    order.respondTo(order.boardRequest!).succeed({ asks: [{ price: 100, size: 0.01 }], bids: [] });
    match(order.rendered(), /100 JPY \(0.0000%\)/);
    t.mock.timers.tick(1);
    const schedule = t.mock.method(globalThis, "setTimeout");

    order.publishExecution(100);
    schedule.mock.restore();
    equal(order.tradeState.currentPrice, 100);
    equal(schedule.mock.calls.some(({ arguments: [, delay] }) => delay === marketFillRefreshMs), false);
});

test("reports a failed bulk cancellation and keeps the child orders visible", (t) => {
    const order = setup(t);
    order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getorders", category: "orders", _namespace: ["trade"] }).succeed([
        { price: 100, side: "BUY", outstanding_size: 0.01 },
    ]);
    const childOrders = order.tradeState.orders;

    order.clearOrders();
    order.respondTo(order.clearLists[0]).succeed([]);
    order.respondTo(order.requests[0]).reject();

    equal(order.state.isOrdering, false);
    equal(order.tradeState.orders, childOrders);
    deepEqual(order.histories.map(({ description, status }) => [description, status]), [
        ["All child orders", "failed"],
    ]);
    deepEqual(order.sounds, ["failure"]);
});

test("keeps a parent order visible when its cancellation times out", async (t) => {
    const order = setup(t, "0.01", { apis: [] });
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getparentorders", category: "parent-orders", _namespace: ["trade"] })
        .succeed([{ parent_order_id: "JCO-timeout" }]);
    order.respondTo(order.parentDetails.get("JCO-timeout")!).succeed({
        parent_order_id: "JCO-timeout",
        parameters: [{ condition_type: "STOP", trigger_price: 200 }],
    });
    await delay(parentOrderDetailBatchMs);
    deepEqual(flattenStopOrders(order.tradeState.parentStopOrders).map(({ price }) => price), [200]);

    order.clearOrders();
    order.respondTo(order.clearLists[0]).succeed([{ parent_order_id: "JCO-timeout" }]);
    order.respondTo(order.requests[0]).succeed();
    order.respondTo(order.requests[1]).fail(
        Object.assign(new Error("Deadline exceeded"), { code: "ECONNABORTED", errno: "ETIME" }),
    );

    equal(order.state.isOrdering, false);
    deepEqual(Object.keys(order.tradeState.parentStopOrders), ["JCO-timeout"]);
    deepEqual(order.histories.map(({ description, status }) => [description, status]), [
        ["Parent order JCO-timeout", "unconfirmed"],
        ["All child orders", "success"],
    ]);
});

test("ignores Clear Orders results from the previous account", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "account-a", secret: "secret-a" });
    t.after(() => saveCredentials(null));
    const parentOrders = order.polls.find(({ category }) => category === "parent-orders")!;
    order.respondTo(parentOrders).succeed([{ parent_order_id: "JCO-old" }]);
    order.clearOrders();
    order.respondTo(order.clearLists[0]).succeed([{ parent_order_id: "JCO-old" }]);
    deepEqual(order.requests.map(({ category }) => category), ["cancel-orders", "cancel-parent-order"]);
    const [bulkCancel, parentCancel] = order.requests;
    const pendingBulkCancel = order.respondTo(bulkCancel);
    const pendingParentCancel = order.respondTo(parentCancel);

    order.navigate("/setting");
    await saveCredentials({ key: "account-b", secret: "secret-b" });
    order.navigate("/");
    pendingParentCancel.disconnect();
    pendingBulkCancel.succeed();

    equal(order.state.isOrdering, false);
    deepEqual(order.histories, []);
    deepEqual(order.sounds, []);
});

test("retries Clear Orders after a parent list failure leaves both order caches empty", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const childOrders = [{ price: 100, side: "BUY", outstanding_size: 0.01 }];
    order.respondTo(order.polls.find(({ category }) => category === "orders")!).succeed(childOrders);

    order.clearOrders();
    order.respondTo(order.requests[0]).succeed();
    order.respondTo(order.clearLists[0]).reject(500);
    deepEqual(order.tradeState.orders, []);
    deepEqual(Object.keys(order.tradeState.parentStopOrders), []);
    equal(order.clearOrdersDisabled, false);

    order.clearOrders();
    equal(order.clearOrdersDisabled, true);
    order.respondTo(order.clearLists[1]).succeed([{ parent_order_id: "JCO-uncached" }]);
    equal(JSON.parse(order.requests[2].send as string).parent_order_id, "JCO-uncached");
    order.respondTo(order.requests[1]).succeed();
    order.respondTo(order.requests[2]).succeed();
    equal(order.clearOrdersDisabled, true);
});

test("ignores a Clear Orders parent list after the account changes", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "account-a", secret: "secret-a" });
    t.after(() => saveCredentials(null));
    const childOrders = [{ price: 100, side: "BUY", outstanding_size: 0.01 }];
    order.respondTo(order.polls.find(({ category }) => category === "orders")!).succeed(childOrders);
    order.clearOrders();
    const previousList = order.respondTo(order.clearLists[0]);

    await saveCredentials({ key: "account-b", secret: "secret-b" });
    order.respondTo(order.polls.filter(({ category }) => category === "orders").at(-1)!).succeed(childOrders);
    order.clearOrders();
    const currentList = order.respondTo(order.clearLists[1]);
    previousList.succeed([{ parent_order_id: "JCO-old" }]);
    deepEqual(order.requests.map(({ category }) => category), ["cancel-orders", "cancel-orders"]);
    equal(order.state.isOrdering, true);

    currentList.succeed([{ parent_order_id: "JCO-current" }]);
    equal(JSON.parse(order.requests[2].send as string).parent_order_id, "JCO-current");
    equal((order.requests[2] as AccountRequest).credentialVersion, currentCredentialVersion());
    order.respondTo(order.requests[1]).succeed();
    equal(order.state.isOrdering, true);
    order.respondTo(order.requests[2]).succeed();
    equal(order.state.isOrdering, false);
});

test("resets account snapshots and ignores late responses after switching credentials", async (t) => {
    const trade = setup(t);
    await saveCredentials({ key: "account-a", secret: "secret-a" });
    t.after(() => saveCredentials(null));
    const orders = trade.polls.find(({ category }) => category === "orders")!;
    const collateral = trade.polls.find(({ category }) => category === "collateral")!;
    const oldVersion = currentCredentialVersion()!;
    const oldOrders = [{ side: "BUY", size: 0.1, price: 100 }];
    trade.respondTo(orders).succeed(oldOrders);
    trade.respondTo(collateral).succeed({ collateral: 1000 });
    trade.respondTo(trade.positionRequests[0]).succeed(oldOrders);
    equal(trade.tradeState.orders.length, 1);
    equal(trade.tradeState.summaryComponentState!.collateral, 1000);
    equal(trade.tradeState.positionStale, false);

    await saveCredentials({ key: "account-b", secret: "secret-b" });
    deepEqual(trade.tradeState.orders, []);
    equal(trade.tradeState.summaryComponentState!.collateral, 0);
    equal(trade.tradeState.positionStale, true);

    const current = trade.respondTo(orders);
    trade.respondTo({ ...orders, credentialVersion: oldVersion }).succeed(oldOrders);
    trade.respondTo({ ...collateral, credentialVersion: oldVersion }).succeed({ collateral: 1000 });
    deepEqual(trade.tradeState.orders, []);
    equal(trade.tradeState.summaryComponentState!.collateral, 0);
    current.succeed([{ side: "SELL", size: 0.2, price: 200 }]);
    deepEqual(trade.tradeState.orders.map(({ price }) => price), [200]);
});

test("settles an unsigned parent cancellation while waiting for the rest of Clear Orders", async (t) => {
    const order = setup(t);
    await saveCredentials(null);
    order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getparentorders", category: "parent-orders", _namespace: ["trade"] }).succeed([
        { parent_order_id: "JCO-unsigned" },
    ]);

    order.clearOrders();
    order.respondTo(order.clearLists[0]).succeed([{ parent_order_id: "JCO-unsigned" }]);
    deepEqual(order.requests.map(({ category }) => category), ["cancel-orders", "cancel-parent-order"]);
    await rejectUnsigned(order.requests[1]);
    equal(order.state.isOrdering, true);
    equal(order.signingAlert?.text, "Could not sign the request to clear orders. Check your bitFlyer credentials in Settings.");

    order.respondTo(order.requests[0]).succeed();
    equal(order.state.isOrdering, false);
    deepEqual(Object.keys(order.tradeState.parentStopOrders), ["JCO-unsigned"]);
    order.clearOrders();
    order.respondTo(order.clearLists[1]).succeed([{ parent_order_id: "JCO-unsigned" }]);
    equal(order.requests.length, 4);
    equal(order.signingAlert, undefined);
});

test("blocks TWAP with missing credentials and immediately after clearing them", async (t) => {
    const order = setup(t);
    await saveCredentials(null);
    order.buyTWAP();
    equal(order.requests.length, 0);
    equal(order.state.twap.remaining, 0);

    await saveCredentials({ key: "test-key", secret: "test-secret" });
    order.buyTWAP();
    equal(order.requests.length, 1);

    const clearing = saveCredentials(null);
    order.buyTWAP();
    await clearing;
    order.buyTWAP();
    equal(order.requests.length, 1);
    equal(order.state.twap.remaining, 0);
    equal(order.state.twap.error, "TWAP stopped because credentials changed.");
});

test("stops TWAP on signing failure and ignores old slices after a restart", async (t) => {
    const order = setup(t, "0.01", { apis: ["setTimeout"] });
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));

    order.buyTWAP();
    const signed = await authorizeRequest(order.requests[0]) as RequestOptions;
    // Flush deferred stream cleanup before starting the dispatch timer.
    t.mock.timers.tick(1);
    const previousResponse = order.respondTo(signed);
    t.mock.timers.tick(1000);

    equal(await authorizeRequest({ ...order.requests[1], send: {} }), null);
    unsignedRequests$.shamefullySendNext(order.requests[1]);
    equal(order.state.twap.remaining, 0);
    equal(order.state.twap.error, "TWAP stopped because an order could not be signed.");
    t.mock.timers.tick(3000);
    equal(order.requests.length, 2);

    order.buyTWAP();
    equal(order.state.twap.remaining, 3);
    equal(order.state.twap.error, undefined);
    previousResponse.succeed();
    equal(order.state.twap.remaining, 3);
    equal(order.histories[0].name, "TWAP");
});

for (const [accountType, maximum] of [["individual", 10], ["corporate", 40]] as const) {
    for (const side of ["BUY", "SELL"] as const) {
        test(`enforces the ${accountType} maximum when closing a ${side} position`, async (t) => {
            const order = setup(t, "0.01", { accountType });
            await saveCredentials({ key: "test-key", secret: "test-secret" });
            t.after(() => saveCredentials(null));

            const positions = order.positionRequests[0];
            order.respondTo(positions).succeed([{ side, size: maximum + 0.00000001, price: 100 }]);
            equal(order.clearPositionDisabled, true);
            order.clearPosition();
            equal(order.requests.length, 0);

            const position = [{ side, size: maximum, price: 100 }];
            order.respondTo(positions).succeed(position);
            equal(order.clearPositionDisabled, false);
            order.respondTo(positions).disconnect();
            equal(order.tradeState.position.size, side === "BUY" ? maximum : -maximum);
            equal(order.clearPositionDisabled, true);
            order.clearPosition();
            equal(order.requests.length, 0);

            order.respondTo(positions).succeed(position);
            equal(order.clearPositionDisabled, false);
            order.clearPosition();
            deepEqual(order.requests.map(({ category }) => category), ["market-order"]);
            const payload = JSON.parse(order.requests[0].send as string);
            equal(payload.side, side === "BUY" ? "SELL" : "BUY");
            equal(payload.size, maximum);
        });
    }
}

test("clears the previous account position and only closes a position from the current account", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "first-key", secret: "first-secret" });
    t.after(() => saveCredentials(null));

    const positions = { url: "https://api.bitflyer.jp/v1/me/getpositions", category: "positions", _namespace: ["trade"] };
    const oldVersion = currentCredentialVersion()!;
    const oldPosition = [{ side: "BUY", size: 0.3, price: 100 }];
    order.respondTo(positions).succeed(oldPosition);
    equal(order.clearPositionDisabled, false);
    order.clearPosition();
    const queuedClose = order.requests[0];
    const previousClose = order.respondTo(queuedClose);
    equal(order.tradeState.positionClose?.settled, false);

    order.navigate("/setting");
    const saving = saveCredentials({ key: "second-key", secret: "second-secret" });
    equal(order.tradeState.position.size, 0);
    equal(Boolean(order.tradeState.positionClose), false);
    order.navigate("/");
    equal(order.clearPositionDisabled, true);
    order.clearPosition();
    await saving;

    order.respondTo({ ...positions, credentialVersion: oldVersion }).succeed(oldPosition);
    equal(order.tradeState.position.size, 0);
    equal(order.clearPositionDisabled, true);
    order.clearPosition();
    equal(order.requests.length, 1);
    equal(await authorizeRequest(queuedClose), null);

    order.respondTo(positions).succeed([]);
    equal(order.clearPositionDisabled, true);
    order.respondTo(positions).succeed([{ side: "SELL", size: 0.1, price: 200 }]);
    equal(order.clearPositionDisabled, false);
    order.clearPosition();
    equal(order.requests.length, 2);
    const close = JSON.parse(order.requests[1].send as string);
    deepEqual({ side: close.side, size: close.size }, { side: "BUY", size: 0.1 });
    const signed = await authorizeRequest(order.requests[1]) as RequestOptions;
    equal((signed.headers as Record<string, string>)["ACCESS-KEY"], "second-key");
    previousClose.succeed();
    equal(order.state.isOrdering, true);
    equal(order.tradeState.positionClose?.settled, false);
    order.clearPosition();
    equal(order.requests.length, 2);
});

test("continues pagination when a previous account's parent-order list arrives", async (t) => {
    const trade = setup(t);
    await saveCredentials({ key: "account-a", secret: "secret-a" });
    t.after(() => saveCredentials(null));

    const list = { ...getParentOrders(), _namespace: ["trade"] };
    const previous = await authorizeRequest(list) as AccountRequest;
    await saveCredentials({ key: "account-b", secret: "secret-b" });
    const current = trade.respondTo(await authorizeRequest(list) as AccountRequest);
    const fullPage = Array.from({ length: parentOrdersPageSize }, (_, index) =>
        ({ id: index + 2, parent_order_id: `parent-${index + 2}` }));

    trade.respondTo(previous).succeed(fullPage);
    equal(trade.pages.length, 0);

    current.succeed(fullPage);
    equal(trade.pages.length, 1);
    const page = await authorizeRequest(trade.pages[0]) as AccountRequest;
    equal((page.headers as Record<string, string>)["ACCESS-KEY"], "account-b");
    trade.respondTo(page).succeed([]);
});

test("a pending IFDOCO from the previous account cannot lock or update the new account", async (t) => {
    const trade = setup(t);
    await saveCredentials({ key: "account-a", secret: "secret-a" });
    t.after(() => saveCredentials(null));
    trade.buy("ifdoco");
    equal(trade.state.isOrdering, true);
    const original = trade.respondTo(trade.requests[0]);

    trade.navigate("/setting");
    await saveCredentials({ key: "account-b", secret: "secret-b" });
    trade.navigate("/");
    equal(trade.state.isOrdering, false);
    trade.buy("market");
    equal(trade.state.isOrdering, true);

    original.disconnect();
    equal(trade.state.isOrdering, true);
    equal(trade.histories.length, 0);
    equal(trade.sounds.length, 0);
});

function rejectUnsigned(request: RequestOptions) {
    return new Promise<void>((resolve, reject) => {
        unsignedRequests$.filter((unsigned) => unsigned === request).take(1).addListener({ next: () => resolve() });
        makeSignedHTTPDriver()(Stream.of<RequestInput | null>(request)).select().addListener({
            next: () => reject(new Error("An unsigned request reached the HTTP driver")),
        });
    });
}

function findNode(node: VNode | null, selector: string): VNode | undefined {
    if (!node) { return undefined; }
    if (node.sel === selector) { return node; }
    return node.children?.map((child) => typeof child === "string" ? undefined : findNode(child, selector)).find(Boolean);
}

test("keeps Clear Position disabled until a full fill is confirmed", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const position = [{ side: "BUY", size: 0.08, price: 40000 }];
    order.respondTo(order.positionRequests[0]).succeed(position);
    equal(order.tradeState.position.size, 0.08);

    order.clearPosition();
    order.clearPosition();
    equal(order.requests.length, 1);
    const { side, size, child_order_type } = JSON.parse(order.requests[0].send as string);
    deepEqual({ side, size, child_order_type }, { side: "SELL", size: 0.08, child_order_type: "MARKET" });

    order.respondTo(order.requests[0]).succeed({ child_order_acceptance_id: "JRF-accepted" });
    equal(order.state.isOrdering, false);
    equal(order.tradeState.positionClose?.rejected, false);
    deepEqual(order.histories.map(({ status }) => status), ["success"]);
    deepEqual(order.sounds, ["success"]);
    order.clearPosition();
    equal(order.requests.length, 1);

    equal(order.positionRequests.length, 2);
    order.respondTo(order.positionRequests[1]).succeed([]);
    equal(order.tradeState.position.size, 0);
    equal(order.tradeState.positionClose, undefined);
    order.clearPosition();
    equal(order.requests.length, 1);
});

test("blocks Clear Position below the minimum order size for a long or short remainder", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const positions = order.positionRequests[0];

    order.respondTo(positions).succeed([{ side: "BUY", size: 0.0005, price: 40000 }]);
    equal(order.tradeState.position.size, 0.0005);
    equal(order.clearPositionDisabled, true);
    match(order.rendered(), /cannot be cleared/);
    order.clearPosition();
    equal(order.requests.length, 0);

    order.respondTo(positions).succeed([{ side: "SELL", size: 0.0005, price: 40000 }]);
    equal(order.tradeState.position.size, -0.0005);
    equal(order.clearPositionDisabled, true);
    match(order.rendered(), /cannot be cleared/);
    order.clearPosition();
    equal(order.requests.length, 0);

    order.respondTo(positions).succeed([{ side: "SELL", size: 0.001, price: 40000 }]);
    equal(order.tradeState.position.size, -0.001);
    equal(order.clearPositionDisabled, false);
    doesNotMatch(order.rendered(), /cannot be cleared/);
    order.clearPosition();
    equal(order.requests.length, 1);
    const { side, size, child_order_type } = JSON.parse(order.requests[0].send as string);
    deepEqual({ side, size, child_order_type }, { side: "BUY", size: 0.001, child_order_type: "MARKET" });
});

test("closes the new short position after a matching refresh confirms a reversal", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const initialPoll = order.positionRequests[0];
    order.respondTo(initialPoll).succeed([{ side: "BUY", size: 0.10, price: 40000 }]);
    order.clearPosition();
    order.respondTo(order.requests[0]).succeed({ child_order_acceptance_id: "JRF-accepted" });

    const short = [{ side: "SELL", size: 0.02, price: 40000 }];
    const refresh = order.positionRequests[1];
    order.respondTo(initialPoll).succeed(short);
    equal(order.clearPositionDisabled, true);
    order.clearPosition();
    equal(order.requests.length, 1);

    order.respondTo(refresh).succeed(short);
    equal(order.tradeState.position.size, -0.02);
    equal(order.clearPositionDisabled, false);
    order.clearPosition();
    equal(order.requests.length, 2);
    const { side, size, child_order_type } = JSON.parse(order.requests[1].send as string);
    deepEqual({ side, size, child_order_type }, { side: "BUY", size: 0.02, child_order_type: "MARKET" });
});

test("uses only the confirmed short remainder after a partial close", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const position = { side: "SELL", size: 0.08, price: 40000 };
    const initialPoll = order.positionRequests[0];
    order.respondTo(initialPoll).succeed([position]);
    order.clearPosition();
    order.respondTo(order.requests[0]).succeed();

    const refresh = order.positionRequests.at(-1)!;
    order.respondTo(initialPoll).succeed([{ ...position, size: 0.04 }]);
    equal(!!order.tradeState.positionClose, true);
    order.respondTo(refresh).succeed([position]);
    equal(!!order.tradeState.positionClose, true);
    order.clearPosition();
    equal(order.requests.length, 1);

    t.mock.timers.tick(10000);
    order.respondTo(order.positionRequests.at(-1)!).succeed([{ ...position, size: 0.03 }]);
    equal(order.tradeState.positionClose, undefined);
    order.clearPosition();
    equal(order.requests.length, 2);
    const { side, size } = JSON.parse(order.requests[1].send as string);
    deepEqual({ side, size }, { side: "BUY", size: 0.03 });
});

test("records an HTTP 200 close rejection as a failed order and plays the failure sound", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    order.respondTo(order.positionRequests[0]).succeed([{ side: "BUY", size: 0.08, price: 40000 }]);
    order.clearPosition();

    order.respondTo(order.requests[0]).succeed({ status: -1, error_message: "Order rejected" });

    equal(order.tradeState.positionClose?.settled, true);
    equal(order.tradeState.positionClose?.rejected, true);
    deepEqual(order.histories.map(({ status }) => status), ["failed"]);
    deepEqual(order.sounds, ["failure"]);
});

test("unlocks an unsigned Clear Position after refreshing the current position", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const position = [{ side: "BUY", size: 0.08, price: 40000 }];
    order.respondTo(order.positionRequests[0]).succeed(position);
    order.clearPosition();

    await rejectUnsigned({ ...order.requests[0], send: {} });
    equal(order.state.isOrdering, false);
    equal(order.clearPositionDisabled, true);
    equal(order.positionRequests.length, 2);

    order.respondTo(order.positionRequests[1]).succeed(position);
    equal(order.clearPositionDisabled, false);
    order.clearPosition();
    equal(order.requests.length, 2);
});

test("disables Clear Position once a position refresh fails and re-enables after a fresh nonzero snapshot", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const position = [{ side: "BUY", size: 0.1, price: 100 }];
    const poll = order.positionRequests[0];
    order.respondTo(poll).succeed(position);
    equal(order.clearPositionDisabled, false);

    order.respondTo(poll).disconnect();
    equal(order.clearPositionDisabled, true);
    order.clearPosition();
    equal(order.requests.length, 0);

    order.respondTo(poll).reject();
    equal(order.clearPositionDisabled, true);
    order.clearPosition();
    equal(order.requests.length, 0);

    order.respondTo(poll).succeed([]);
    equal(order.clearPositionDisabled, true);
    order.clearPosition();
    equal(order.requests.length, 0);

    order.respondTo(poll).succeed(position);
    equal(order.clearPositionDisabled, false);
    order.clearPosition();
    equal(order.requests.length, 1);
});

test("expires Clear Position while refreshes are pending and restores it after a fresh snapshot", async (t) => {
    const order = setup(t, "0.01", { apis: ["Date", "setInterval", "setTimeout"] });
    const timeout = t.mock.method(globalThis, "setTimeout");
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const position = [{ side: "BUY", size: 0.1, price: 100 }];
    order.respondTo(order.positionRequests[0]).succeed(position);
    equal(order.clearPositionDisabled, false);

    t.mock.timers.tick(10_000);
    order.respondTo(order.positionRequests[1]).succeed(position);
    t.mock.timers.tick(5_000);
    equal(order.clearPositionDisabled, false);

    t.mock.timers.tick(5_000);
    t.mock.timers.setTime(Date.now() + 5_000);
    order.clearPosition();
    equal(order.requests.length, 0);
    const snapshotExpirations = timeout.mock.calls.filter(({ arguments: [, delay] }) => delay === 15_000);
    equal(snapshotExpirations.length, 2);
    snapshotExpirations[1].arguments[0]();
    equal(order.clearPositionDisabled, true);
    equal(order.tradeState.position.size, 0.1);
    order.clearPosition();
    equal(order.requests.length, 0);

    order.respondTo(order.positionRequests[2]).succeed(position);
    equal(order.clearPositionDisabled, false);
    order.clearPosition();
    equal(order.requests.length, 1);
});

test("blocks Clear Position after malformed position responses for the current account", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const position = [{ side: "BUY", size: 0.1, price: 100 }];
    const poll = order.positionRequests[0];
    order.respondTo(poll).succeed(position);
    equal(order.clearPositionDisabled, false);

    order.respondTo({ ...poll, credentialVersion: -1 }).succeed({ error_message: "Position unavailable" });
    equal(order.clearPositionDisabled, false);

    for (const malformed of [{ error_message: "Position unavailable" }, [{ ...position[0], size: "0.1" }]]) {
        order.respondTo(poll).succeed(malformed);
        equal(order.tradeState.position.size, 0.1);
        equal(order.clearPositionDisabled, true);
        order.clearPosition();
        equal(order.requests.length, 0);

        order.respondTo(poll).succeed(position);
        equal(order.clearPositionDisabled, false);
    }

    order.clearPosition();
    equal(order.requests.length, 1);
});

test("allows retry after a definite rejection and a fresh unchanged position", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));
    const position = [{ side: "BUY", size: 0.08, price: 40000 }];
    const initialPoll = order.positionRequests[0];
    order.respondTo(initialPoll).succeed(position);
    order.clearPosition();

    order.respondTo(order.requests[0]).reject(400);
    equal(order.state.isOrdering, false);
    deepEqual(order.histories.map(({ status }) => status), ["failed"]);
    equal(order.positionRequests.length, 2);
    order.respondTo(initialPoll).succeed(position);
    order.clearPosition();
    equal(order.requests.length, 1);

    order.respondTo(order.positionRequests[1]).succeed({ error_message: "Position unavailable" });
    order.clearPosition();
    equal(order.requests.length, 1);

    t.mock.timers.tick(10000);
    order.respondTo(order.positionRequests.at(-1)!).succeed(position);
    equal(order.tradeState.positionClose, undefined);
    order.clearPosition();
    equal(order.requests.length, 2);
    const { side, size } = JSON.parse(order.requests[1].send as string);
    deepEqual({ side, size }, { side: "SELL", size: 0.08 });
});

for (const failure of ["network", 408, 503] as const) {
    test(`waits for position reconciliation after an ambiguous ${failure} failure`, async (t) => {
        const order = setup(t);
        await saveCredentials({ key: "test-key", secret: "test-secret" });
        t.after(() => saveCredentials(null));
        const position = [{ side: "BUY", size: 0.08, price: 40000 }];
        order.respondTo(order.positionRequests[0]).succeed(position);
        order.clearPosition();

        order.navigate("/setting");
        const response = order.respondTo(order.requests[0]);
        if (failure === "network") response.disconnect();
        else response.reject(failure);
        order.navigate("/");
        deepEqual(order.histories.map(({ status, timedOut }) => ({ status, timedOut })), [
            { status: "unconfirmed", timedOut: undefined },
        ]);
        equal(order.tradeState.positionClose?.rejected, false);
        summaryView(Stream.of<SummaryState>({
            ...order.tradeState,
            priceAlert: order.tradeState.summaryComponentState!.priceAlert,
            collateral: 0,
            marketState: { health: "", state: "" },
        })).addListener({ next: (vnode) => match(JSON.stringify(vnode), /"text":"Unconfirmed"/) });
        order.clearPosition();
        equal(order.requests.length, 1);

        order.respondTo(order.positionRequests.at(-1)!).succeed(position);
        equal(!!order.tradeState.positionClose, true);
        order.clearPosition();
        equal(order.requests.length, 1);

        t.mock.timers.tick(10000);
        order.respondTo(order.positionRequests.at(-1)!).succeed([]);
        equal(order.tradeState.positionClose, undefined);
        order.clearPosition();
        equal(order.requests.length, 1);
    });
}

for (const category of ["limit-order", "cancel-orders", "market-order"] as const) {
    test(`aborts a stalled ${category} and displays it as unconfirmed without retrying`, { timeout: 5_000 }, async (t) => {
        const paths: string[] = [];
        const server = createServer((request, response) => {
            request.resume();
            paths.push(new URL(request.url!, "http://localhost").pathname);
            if (paths.length === 1) {
                return;
            }
            response.end();
        });
        t.after(() => {
            server.closeAllConnections();
            server.close();
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address() as { port: number };
        const order = setup(t, "0.01", { writeOrigin: `http://127.0.0.1:${address.port}`, apis: [] });
        order.enterPrice("10000");
        const position = [{ side: "BUY", size: 0.08, price: 40000 }];
        if (category === "market-order") {
            await saveCredentials({ key: "test-key", secret: "test-secret" });
            t.after(() => saveCredentials(null));
            order.respondTo(order.positionRequests[0]).succeed(position);
        }
        if (category === "cancel-orders") {
            order.respondTo({ url: "https://api.bitflyer.jp/v1/me/getorders", category: "orders", _namespace: ["trade"] })
                .succeed([{ side: "BUY", size: 0.1, price: 100 }]);
        }
        const submit = {
            "limit-order": () => order.buy("limit"),
            "cancel-orders": order.clearOrders,
            "market-order": order.clearPosition,
        }[category];
        const path = category === "cancel-orders" ? "/v1/me/cancelallchildorders" : "/v1/me/sendchildorder";

        const receivedFirst = once(server, "request");
        submit();
        submit();
        equal(order.state.isOrdering, true);
        order.navigate("/setting");
        const [, stalledResponse] = await receivedFirst;
        if (category === "cancel-orders") { order.respondTo(order.clearLists[0]).succeed([]); }
        await once(stalledResponse, "close");
        order.navigate("/");
        equal(order.state.isOrdering, false);
        deepEqual(paths, [path]);
        equal(order.requests.length, 1);
        deepEqual(order.histories.map(({ status }) => status), ["unconfirmed"]);
        deepEqual(order.sounds, ["failure"]);
        summaryView(Stream.of<SummaryState>({
            ...order.tradeState,
            priceAlert: order.tradeState.summaryComponentState!.priceAlert,
            collateral: 0,
            marketState: { health: "", state: "" },
        })).addListener({ next: (vnode) => match(JSON.stringify(vnode), /Unconfirmed \(timed out\)/) });

        if (category === "market-order") {
            order.respondTo(order.positionRequests.at(-1)!).succeed(position);
            submit();
            equal(order.requests.length, 1);
            equal(order.tradeState.positionClose?.settled, true);
            equal(order.tradeState.positionClose?.rejected, false);
            return;
        }

        const received = once(server, "request");
        submit();
        await received;
        deepEqual(paths, [path, path]);
        equal(order.requests.length, 2);
    });
}

test("revisiting the active Trade route keeps the TWAP schedule running", async (t) => {
    const order = setup(t, "0.01", { apis: ["setTimeout"] });
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));

    order.buyTWAP();
    const firstSlice = order.requests[0];
    const signing = authorizeRequest(firstSlice);
    const scheduleId = order.state.twap.scheduleId;
    order.navigate("/");
    equal(order.state.twap.scheduleId, scheduleId);
    equal(order.state.twap.remaining, 3);
    ok(await signing);

    // Flush deferred stream cleanup before starting the dispatch timer.
    t.mock.timers.tick(1);
    order.respondTo(firstSlice).succeed({ child_order_acceptance_id: "JRF-TWAP" });
    t.mock.timers.tick(999);
    deepEqual(order.requests.map(({ category }) => category), ["twap-order"]);
    t.mock.timers.tick(1);
    deepEqual(order.requests.map(({ category }) => category), ["twap-order", "twap-order"]);
    equal(order.state.twap.scheduleId, scheduleId);
});

test("leaving Trade cancels a TWAP slice that is still signing", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "test-key", secret: "test-secret" });
    t.after(() => saveCredentials(null));

    order.buyTWAP();
    const signing = authorizeRequest(order.requests[0]);
    order.navigate("/setting");
    equal(order.state.twap.remaining, 0);
    equal(order.state.twap.scheduleId, undefined);
    equal(await signing, null);

    order.navigate("/");
    t.mock.timers.tick(1000);
    equal(order.requests.length, 1);
    order.buyTWAP();
    equal(order.state.twap.remaining, 3);
    equal(order.requests.length, 2);
});

for (const route of ["/", "/setting"]) {
    for (const outcome of ["success", "failed", "deadline", "disconnect", "gateway timeout"] as const) {
        test(`records and notifies a TWAP slice once when it settles on ${route} (${outcome})`, async (t) => {
            const order = setup(t, "0.01", { twapSlices: 2 });
            await saveCredentials({ key: "test-key", secret: "test-secret" });
            t.after(() => saveCredentials(null));
            order.enterSize("0.02");
            order.buyTWAP();
            equal(order.state.twap.remaining, 2);
            deepEqual(order.requests.map(({ category }) => category), ["twap-order"]);
            const response = order.respondTo(order.requests[0]);

            if (route === "/setting") {
                order.navigate(route);
                equal(order.state.twap.remaining, 0);
                equal(order.state.twap.scheduleId, undefined);
                t.mock.timers.tick(1000);
                equal(order.requests.length, 1);
            }

            response.progress();
            deepEqual(order.histories, []);
            deepEqual(order.sounds, []);
            if (outcome === "success") response.succeed({ child_order_acceptance_id: "JRF-TWAP" });
            else if (outcome === "failed") response.reject();
            else if (outcome === "disconnect") response.disconnect();
            else if (outcome === "gateway timeout") response.fail(Object.assign(new Error("Gateway Timeout"), { status: 504 }));
            else response.fail(Object.assign(new Error("Deadline exceeded"), { code: "ECONNABORTED", errno: "ETIME" }));

            const status = outcome === "success" || outcome === "failed" ? outcome : "unconfirmed";
            deepEqual(order.requests.map(({ category }) => category), ["twap-order"]);

            const sounds = [status === "success" ? "success" : "failure"];
            deepEqual(order.sounds, sounds);
            if (route === "/setting") {
                order.navigate("/");
                t.mock.timers.tick(1000);
                equal(order.requests.length, 1);
            }
            equal(order.state.twap.remaining, route === "/setting" ? 0 : 1);
            deepEqual(order.histories.map(({ name, description, status }) => ({ name, description, status })), [
                { name: "TWAP", description: "BUY / 0.01 / MARKET", status },
            ]);
            deepEqual(order.sounds, sounds);
            if (status === "unconfirmed") {
                const label = outcome === "deadline" ? "Unconfirmed (timed out)" : "Unconfirmed";
                summaryView(Stream.of<SummaryState>({
                    ...order.tradeState,
                    priceAlert: order.tradeState.summaryComponentState!.priceAlert,
                    collateral: 0,
                    marketState: { health: "", state: "" },
                })).addListener({ next: (vnode) => equal(JSON.stringify(vnode).includes(`"text":"${label}"`), true) });
            }
        });
    }
}

for (const route of ["/", "/setting"]) {
    for (const failure of ["deadline", "disconnect"] as const) {
        test(`records an unconfirmed TWAP slice once after a ${failure} on ${route}`, (t) => {
            const order = setup(t);
            Array.from({ length: HISTORY_LIMIT }, (_, index) => {
                order.buy("market");
                order.respondTo(order.requests[index]).succeed();
            });
            const previous = order.histories;
            const request = twapSliceOrder(0.01, "BUY", Symbol());
            const response = order.respondTo({ ...request, _namespace: ["trade"] });

            if (route === "/setting") order.navigate(route);
            if (failure === "deadline") {
                response.fail(Object.assign(new Error("Deadline exceeded"), { code: "ECONNABORTED", errno: "ETIME" }));
            } else {
                response.disconnect();
            }
            const { name, status, timedOut } = order.histories[0];
            deepEqual({ name, status, timedOut }, {
                name: "TWAP",
                status: "unconfirmed",
                timedOut: failure === "deadline" ? true : undefined,
            });
            deepEqual(order.histories.slice(1), previous.slice(0, HISTORY_LIMIT - 1));

            if (route === "/setting") order.navigate("/");
            equal(order.histories.length, HISTORY_LIMIT);
            const label = failure === "deadline" ? "Unconfirmed (timed out)" : "Unconfirmed";
            summaryView(Stream.of<SummaryState>({
                ...order.tradeState,
                priceAlert: order.tradeState.summaryComponentState!.priceAlert,
                collateral: 0,
                marketState: { health: "", state: "" },
            })).addListener({ next: (vnode) => equal(JSON.stringify(vnode).includes(`"text":"${label}"`), true) });
        });
    }
}

test("ignores order and cancellation deadlines from the previous account", async (t) => {
    const order = setup(t);
    await saveCredentials({ key: "first-key", secret: "first-secret" });
    t.after(() => saveCredentials(null));
    order.buy("market");
    const market = order.respondTo(order.requests[0]);
    const cancel = order.respondTo({
        url: "https://api.bitflyer.jp/v1/me/cancelallchildorders",
        category: "cancel-orders",
        send: "{}",
    });

    order.navigate("/setting");
    await saveCredentials({ key: "second-key", secret: "second-secret" });
    const deadline = Object.assign(new Error("Deadline exceeded"), { code: "ECONNABORTED", errno: "ETIME" });
    market.fail(deadline);
    cancel.fail(deadline);

    order.navigate("/");
    deepEqual(order.histories, []);
});

test("ignores write deadlines from the previous account", async (t) => {
    const trade = setup(t);
    const pending = [
        cancelOrders(),
        limitOrder(10000, 0.01, "BUY"),
        stopOrder(110000, 0.01, "BUY"),
        twapSliceOrder(0.01, "BUY", Symbol()),
    ]
        .map((request) => trade.respondTo({ ...request as RequestOptions, _namespace: ["trade"] }));

    trade.navigate("/setting");
    await saveCredentials({ key: "account-b", secret: "secret-b" });
    t.after(() => saveCredentials(null));
    const timeout = Object.assign(new Error("Deadline exceeded"), { code: "ECONNABORTED", errno: "ETIME" });
    pending.forEach((response) => response.fail(timeout));
    trade.navigate("/");

    deepEqual(trade.histories, []);
    deepEqual(trade.sounds, []);
});

function setup(t: TestContext, width = "0.01", options: {
    accountType?: AccountType;
    groupedSize?: number;
    initialPrice?: number | null;
    writeDeadline?: number;
    twapSlices?: number;
    writeOrigin?: string;
    apis?: Array<"Date" | "setInterval" | "setTimeout">;
} = {}) {
    const { groupedSize = 100, initialPrice = 10000000, writeDeadline = 250, twapSlices = 3, writeOrigin, apis = ["setInterval", "setTimeout"] } = options;
    if (apis.length > 0) t.mock.timers.enable({ apis, now: 1000 });
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { "api-key": "test", "api-secret": "test" } });
    t.after(() => {
        if (originalStorage) {
            Object.defineProperty(globalThis, "localStorage", originalStorage);
        } else {
            Reflect.deleteProperty(globalThis, "localStorage");
        }
    });

    const marketBuyEvents = new EventEmitter();
    const buy$ = {
        ifdoco: Stream.create<null>(),
        limit: Stream.create<null>(),
        market: Stream.create<null>({ start() {}, stop: () => marketBuyEvents.emit("stop") }),
        stop: Stream.create<null>(),
    };
    const sizeInput$ = Stream.create<{ target: { value: string } }>();
    const settingInputs = {
        "price-width": Stream.create<{ target: { value: string } }>(),
        ratio: Stream.create<{ target: { value: string } }>(),
        "twap-slices": Stream.create<{ target: { value: string } }>(),
        "twap-interval": Stream.create<{ target: { value: string } }>(),
    };
    const priceInput$ = Stream.createWithMemory<{ target: { value: string } }>();
    priceInput$.shamefullySendNext({ target: { value: "100000" } });
    const triggerInput$ = Stream.createWithMemory<{ target: { value: string } }>();
    triggerInput$.shamefullySendNext({ target: { value: "11000000" } });
    const sellStop$ = Stream.create<null>();
    const sellIFDOCO$ = Stream.create<null>();
    const board$ = Stream.create<BoardLevels>();
    const groupPlus$ = Stream.create<null>();
    const bookClick$ = {
        ask: Stream.create<{ currentTarget: { dataset: Record<string, string> } }>(),
        bid: Stream.create<{ currentTarget: { dataset: Record<string, string> } }>(),
    };
    const connected$ = Stream.createWithMemory<boolean>();
    connected$.shamefullySendNext(true);
    const refreshExecutions$ = Stream.create<null>();
    const buyTWAP$ = Stream.create<null>();
    const clearPosition$ = Stream.create<null>();
    const clearOrders$ = Stream.create<null>();
    const executionBatch$ = Stream.create<Execution[]>();
    const publishExecution = (price: number) => executionBatch$.shamefullySendNext([{ side: "BUY", price }]);
    const responses$ = Stream.create<MemoryStream<Response> & ResponseStream>();
    const writes$ = Stream.create<RequestInput | null>();
    const transport$ = makeHTTPDriver(writeDeadline)(writes$).select();
    const source = new MainHTTPSource(Stream.merge(responses$, transport$), "HTTP");
    const state$ = Stream.createWithMemory<{ trade?: TradeState }>();
    const history$ = Stream.createWithMemory<{ pathname: string }>();
    history$.shamefullySendNext({ pathname: "/" });
    const orderEvents = {
        ...Object.fromEntries(Object.entries(settingInputs).map(([name, input]) => [`#${name}-input`, { input }])),
        ".board-header": { ".plus": { click: groupPlus$ } },
        ".ask": { click: bookClick$.ask },
        ".bid": { click: bookClick$.bid },
        ".refresh-executions": { click: refreshExecutions$ },
        "#price-input": { input: priceInput$ },
        "#size-input": { input: sizeInput$ },
        "#trigger-price-input": { input: triggerInput$ },
        ".order-buttons": { ".clear-order-button": { click: clearOrders$ }, ".clear-button": { click: clearPosition$ } },
        ".limit-order-buttons": { ".buy-button": { click: buy$.limit } },
        ".market-order-buttons": { ".buy-button": { click: buy$.market } },
        ".stop-order-buttons": { ".buy-button": { click: buy$.stop }, ".sell-button": { click: sellStop$ } },
        ".twap-order-buttons": {
            ".buy-button": { click: buyTWAP$ },
            ".cancel-button": { click: Stream.never() },
        },
        ".ranged-ifdoco-order-buttons": {
            ".buy-button": { click: buy$.ifdoco },
            ".sell-button": { click: sellIFDOCO$ },
        },
    };
    const storedValues: Record<string, string> = {
        [accountTypeStorageKey]: options.accountType ?? "",
        [groupSizeStorageKey]: String(groupedSize),
        [storageKeys.priceWidth]: width,
        [twapStorageKeys.interval]: "1",
        [twapStorageKeys.slices]: String(twapSlices),
        [storageKeys.size]: "0.03",
    };
    const main: Sinks = routerify(Root, switchPath)({
        DOM: mockDOMSource({ ".___trade": new Proxy({}, { get: (_, selector) =>
            typeof selector === "string" && selector.startsWith(".___cycle") ? orderEvents : undefined,
        }) }),
        HTTP: source,
        history: history$,
        socket: {
            connected$,
            board$,
            childOrderEvent$: Stream.never(),
            execution$: Stream.never(),
            executionBatch$,
            parentOrderEvent$: Stream.never(),
            reconnect$: Stream.never(),
        },
        state: new StateSource(state$, "state"),
        storage: { local: { getItem: (key: string) => Stream.of(storedValues[key] ?? "0.01") } },
    } as unknown as Omit<Sources, "router"> & { history: typeof history$ });

    let state: { trade?: TradeState } | undefined;
    const reducers = main.state.subscribe({
        next: (reduce) => {
            state = reduce(state);
            if (state) {
                state$.shamefullySendNext(state);
            }
        },
    });
    const requests: RequestOptions[] = [];
    let boardRequest: AccountRequest | undefined;
    const polls: AccountRequest[] = [];
    const pages: AccountRequest[] = [];
    const parentDetails = new Map<string, RequestOptions>();
    const http = main.HTTP.subscribe({ next: (request) => {
        const options = request as AccountRequest;
        if (options.category === "parent-orders-page") { pages.push(options); }
        if (options.category === "board") { boardRequest = options; }
        if (options.method === "GET") { polls.push(options); }
        if (options.category === "parent-order") {
            parentDetails.set(new URL(options.url).searchParams.get("parent_order_id")!, options);
        }
        if (["ifdoco-order", "market-order", "limit-order", "stop-order", "twap-order", "cancel-orders", "cancel-parent-order", "executions"]
            .includes(options.category as string)) {
            requests.push(options);
            if (writeOrigin) {
                writes$.shamefullySendNext({
                    ...options,
                    credentialVersion: currentCredentialVersion() ?? undefined,
                    url: writeOrigin + new URL(options.url).pathname,
                } as AccountRequest);
            }
        }
    } });
    let vNode: VNode;
    const dom = main.DOM.subscribe({ next: (node) => { vNode = node; } });
    const sounds: Sound[] = [];
    const audio = main.sound!.subscribe({ next: (sound) => sounds.push(sound) });
    if (initialPrice !== null) publishExecution(initialPrice);
    t.after(async () => {
        dom.unsubscribe();
        audio.unsubscribe();
        http.unsubscribe();
        reducers.unsubscribe();
        // Let xstream stop its timers before the next test installs timer mocks.
        if (apis.includes("setTimeout")) t.mock.timers.tick(1);
        else await new Promise<void>((resolve) => setTimeout(resolve, 30));
    });

    return {
        get boardRequest() { return boardRequest; },
        increaseBookGrouping: () => groupPlus$.shamefullySendNext(null),
        clickBookRow(side: keyof typeof bookClick$) {
            const rowData = findNode(vNode, `div.${side}`)?.data?.dataset;
            ok(rowData);
            const dataset = Object.fromEntries(Object.entries(rowData).map(([key, value]) => [key, String(value)]));
            bookClick$[side].shamefullySendNext({ currentTarget: { dataset } });
        },
        get limitPrice() { return findNode(vNode, "input#price-input")?.data?.attrs?.value; },
        waitForMarketBuyStop: () => once(marketBuyEvents, "stop", { signal: AbortSignal.timeout(1000) }),
        buy: (category: keyof typeof buy$) => buy$[category].shamefullySendNext(null),
        buyTWAP: () => buyTWAP$.shamefullySendNext(null),
        clearPosition: () => clearPosition$.shamefullySendNext(null),
        orderDisabled(section: string, side: string) {
            const buttons = findNode(vNode, `div.${section}-order-buttons.order-buttons`);
            return buttons && findNode(buttons, `button.${side}-button`)?.data?.attrs?.disabled;
        },
        get clearPositionDisabled() { return findNode(vNode, "button.clear-button")?.data?.attrs?.disabled; },
        get positionRequests() { return polls.filter(({ category }) => category === "positions"); },
        clearOrders: () => clearOrders$.shamefullySendNext(null),
        disabledSides: (orderType: "stop" | "ranged-ifdoco") =>
            (findNode(vNode, "div." + orderType + "-order-buttons.order-buttons")?.children as VNode[])
                .filter(({ sel }) => sel?.startsWith("button."))
                .map(({ data }) => data?.attrs?.disabled),
        get clearOrdersDisabled() { return findNode(vNode, "button.clear-order-button")?.data?.attrs?.disabled; },
        enterSize: (value: string) => sizeInput$.shamefullySendNext({ target: { value } }),
        enterSetting: (name: keyof typeof settingInputs, value: string) =>
            settingInputs[name].shamefullySendNext({ target: { value } }),
        storage: main.storage,
        enterPrice: (value: string) => priceInput$.shamefullySendNext({ target: { value } }),
        rendered: () => JSON.stringify(vNode),
        setConnected: (connected: boolean) => connected$.shamefullySendNext(connected),
        updateBoard: (delta: BoardLevels) => board$.shamefullySendNext(delta),
        enterTriggerPrice: (value: string) => triggerInput$.shamefullySendNext({ target: { value } }),
        get executions() { return state!.trade!.executionsComponentState!; },
        get histories() { return state!.trade!.histories; },
        get historyRows() { return (findNode(vNode, "ul.histories")?.children ?? []) as VNode[]; },
        waitForHistoryCount: (count: number) => new Promise<void>((resolve) => {
            const subscription = state$.filter(({ trade }) => trade?.histories.length === count)
                .take(1).subscribe({ next: () => resolve() });
            t.after(() => subscription.unsubscribe());
        }),
        navigate: (pathname: string) => history$.shamefullySendNext({ pathname }),
        pages,
        get clearLists() { return polls.filter(({ category }) => category === clearParentOrdersCategory); },
        parentDetails,
        polls,
        publishExecution,
        refreshExecutions: () => refreshExecutions$.shamefullySendNext(null),
        requests,
        sounds,
        respondTo(input: AccountRequest) {
            const request = { credentialVersion: currentCredentialVersion() ?? undefined, ...input };
            const response$ = Object.assign(Stream.createWithMemory<Response>(), { request });
            responses$.shamefullySendNext(response$);
            const respondOK = (text: string) => {
                response$.shamefullySendNext({ request, status: 200, text } as unknown as Response);
                response$.shamefullySendComplete();
            };
            return {
                fail: (error: Error) => response$.shamefullySendError(error),
                disconnect: () => response$.shamefullySendError(new Error("Disconnected")),
                reject: (status = 400) => response$.shamefullySendError({
                    response: { request, status, text: JSON.stringify({ status: -1, error_message: "Order rejected" }) },
                }),
                progress: () => response$.shamefullySendNext({ request } as unknown as Response),
                respondOK,
                succeed: (body = acceptedOrderBody(request.url)) => respondOK(body === undefined ? "" : JSON.stringify(body)),
            };
        },
        sellStop: () => sellStop$.shamefullySendNext(null),
        sellIFDOCO: () => sellIFDOCO$.shamefullySendNext(null),
        get signingAlert() { return findNode(vNode, "div.order-signing-error"); },
        get summaryPrice() {
            const price = findNode(vNode, "div.current-price");
            return price && findNode(price, "span.number")?.text;
        },
        get state() { return state!.trade!.orderComponentState!; },
        get tradeState() { return state!.trade!; },
    };
}


function acceptedOrderBody(url: string): unknown {
    const path = new URL(url).pathname;
    if (path === "/v1/me/sendchildorder") return { child_order_acceptance_id: acceptanceId };
    if (path === "/v1/me/sendparentorder") return { parent_order_acceptance_id: acceptanceId };
    return undefined;
}
