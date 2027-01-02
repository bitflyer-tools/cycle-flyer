import {button, div, span, VNode} from "@cycle/dom";
import Stream from "xstream";
import dropRepeats from "xstream/extra/dropRepeats";
import {BoardOrder} from "../../../models/boardOrder";
import {Order} from "../../../models/order";
import {Position} from "../../../models/position";
import {StopOrder} from "../../../models/stopOrder";
import {ceilBy, floorBy} from "../../../util";
import {throttleLatest} from "../throttleLatest";
import {State} from "./";

export const view = (state$: Stream<State>) => {
    const orderTotals = memoizeMarkerTotals(false);
    const stopTotals = memoizeMarkerTotals(true);

    return state$
        .map(({ board, boardRevision, groupedSize, orders, stopOrders, position }) => ({
            board,
            boardRevision,
            groupedSize,
            orders: orderTotals(orders, groupedSize),
            stops: stopTotals(stopOrders, groupedSize),
            positionSide: position.side,
            positionPrice: positionBucket(position, groupedSize),
        }))
        .compose(dropRepeats((previous, next) =>
            previous.board === next.board
            && previous.boardRevision === next.boardRevision
            && previous.groupedSize === next.groupedSize
            && previous.positionSide === next.positionSide
            && Object.is(previous.positionPrice, next.positionPrice)
            && sameMarkerTotals(previous.orders, next.orders)
            && sameMarkerTotals(previous.stops, next.stops)))
        .compose((updates$) => throttleLatest(updates$, 100))
        .map((state) => {
            const { orders, stops } = state;
            return div(".board", [
                div(".board-header", [
                    span("Group"),
                    button(".minus", "-"),
                    span(".grouped-size", state.groupedSize),
                    button(".plus", "+"),
                    span("Spread"),
                    span(".spread", state.board.spread()?.toLocaleString() ?? "—"),
                ]),
                div(".asks", state.board.groupedAsks(state.groupedSize).map((ask: BoardOrder) =>
                    div(".ask", { dataset: { price: ask.price, groupedSize: state.groupedSize } }, [
                        span(".bar", { style: barStyle(ask.size) }),
                        myPosition(state, ask, "SELL"),
                        marker(".my-order", orders.asks.get(ask.price)),
                        marker(".my-stop-order", stops.asks.get(ask.price)),
                        span(padWithZero(ask.size)),
                        span(ask.price.toLocaleString()),
                    ]),
                )),
                div(".bids", state.board.groupedBids(state.groupedSize).map((bid: BoardOrder) =>
                    div(".bid", { dataset: { price: bid.price, groupedSize: state.groupedSize } }, [
                        span(".bar", { style: barStyle(bid.size) } ),
                        span(bid.price.toLocaleString()),
                        span(padWithZero(bid.size)),
                        marker(".my-order", orders.bids.get(bid.price)),
                        marker(".my-stop-order", stops.bids.get(bid.price)),
                        myPosition(state, bid, "BUY"),
                    ]),
                )),
            ]);
        });
};

const padWithZero = (n: number): string => n.toFixed(8).toString();

const barStyle = (size: number): object => {
    const s = size / 50 * 100;
    const width = s > 100 ? 100 : s;
    return { width: `${width}%` };
};

const positionBucket = (position: Position, groupedSize: number): number | undefined => {
    const price = position.displayPrice;
    if (price === 0) { return undefined; }
    return position.side === "SELL" ? ceilBy(price, groupedSize) : floorBy(price, groupedSize);
};

const myPosition = (
    state: { positionSide: string; positionPrice: number | undefined },
    order: BoardOrder,
    side: "BUY" | "SELL",
): VNode | null =>
    state.positionSide === side && state.positionPrice === order.price ? span(".my-position", "💰") : null;

const marker = (selector: string, total: number | undefined): VNode | null =>
    total === undefined ? null : span(selector, total.toString());

const memoizeMarkerTotals = (isStop: boolean) => {
    let previousOrders: ReadonlyArray<Order | StopOrder> | undefined;
    let previousGroupedSize: number | undefined;
    let totals: MarkerTotals;

    return (orders: ReadonlyArray<Order | StopOrder>, groupedSize: number) => {
        if (orders !== previousOrders || groupedSize !== previousGroupedSize) {
            totals = groupMarkerTotals(orders, groupedSize, isStop);
            previousOrders = orders;
            previousGroupedSize = groupedSize;
        }
        return totals;
    };
};

const sameMarkerTotals = (previous: MarkerTotals, next: MarkerTotals): boolean =>
    previous === next || (sameBuckets(previous.asks, next.asks) && sameBuckets(previous.bids, next.bids));

const sameBuckets = (previous: Map<number, number>, next: Map<number, number>): boolean => {
    if (previous.size !== next.size) { return false; }
    for (const [price, size] of previous) {
        if (!Object.is(size, next.get(price))) { return false; }
    }
    return true;
};

type MarkerTotals = ReturnType<typeof groupMarkerTotals>;

const groupMarkerTotals = (orders: ReadonlyArray<Order | StopOrder>, groupedSize: number, isStop: boolean) => {
    const asks = new Map<number, number>();
    const bids = new Map<number, number>();

    orders.forEach((order) => {
        const side = order.side;
        if (side !== "BUY" && side !== "SELL") { return; }
        const displaysOnAsk = isStop ? side === "BUY" : side === "SELL";
        const price = displaysOnAsk ? ceilBy(order.price, groupedSize) : floorBy(order.price, groupedSize);
        if (Number.isNaN(price)) { return; }
        const buckets = displaysOnAsk ? asks : bids;
        buckets.set(price, (buckets.get(price) ?? 0) + order.size);
    });

    return { asks, bids };
};
