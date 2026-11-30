import {Reducer} from "@cycle/state";
import Stream from "xstream";
import {Board} from "../../../models/board";
import {Position} from "../../../models/position";
import {ceilBy, floorBy} from "../../../util";
import {State} from "./";
import {Actions} from "./intent";

export const model = (actions: Actions, boardReducer$: Stream<Reducer<State>>): Stream<Reducer<State>> => {
    const defaultReducer$ = Stream.of<Reducer<State>>((state) => state || createDefaultState());

    const askPriceReducer$ = actions.onClickAsk$
        .map(({ price, groupedSize }) => (state: State) => ({ ...state, price: floorBy(price - 1, groupedSize) }));

    const bidPriceReducer$ = actions.onClickBid$
        .map(({ price, groupedSize }) => (state: State) => ({ ...state, price: ceilBy(price + 1, groupedSize) }));

    const groupedSizePlusReducer$ = actions.onClickGroupSizePlusButton$
        .map((_) => (state: State) => ({ ...state, groupedSize: plusGroupedSizeFor(state.groupedSize) }));

    const groupedSizeMinusReducer$ = actions.onClickGroupSizeMinusButton$
        .map((_) => (state: State) => ({ ...state, groupedSize: minusGroupedSizeFor(state.groupedSize) }));

    const groupedSizeLoadedReducer$ = actions.onGroupSizeLoaded$
        .map((groupedSize) => (state: State) => ({ ...state, groupedSize }));

    return Stream.merge(
        defaultReducer$,
        askPriceReducer$,
        bidPriceReducer$,
        boardReducer$,
        groupedSizeLoadedReducer$,
        groupedSizeMinusReducer$,
        groupedSizePlusReducer$,
    ) as Stream<Reducer<State>>;
};

const createDefaultState = (): State => ({
    board: new Board({ bids: [], asks: [] }),
    currentPrice: 0,
    groupedSize: 1,
    orders: [],
    position: new Position([]),
    price: 0,
    stopOrders: [],
});

const groupSize: number[] = [1, 50, 100, 200, 300, 400, 500, 1000, 2000, 3000, 4000, 5000, 10000, 25000, 50000];

const plusGroupedSizeFor = (groupingSize: number): number =>
    groupSize.filter((size: number) => size > groupingSize)[0] || groupingSize;

const minusGroupedSizeFor = (groupingSize: number): number =>
    groupSize.filter((size: number) => size < groupingSize).slice(-1)[0] || groupingSize;
