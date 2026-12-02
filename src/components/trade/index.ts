import {DOMSource, MainDOMSource, VNode} from "@cycle/dom";
import {HTTPSource, RequestInput} from "@cycle/http";
import isolate from "@cycle/isolate";
import {Reducer, StateSource} from "@cycle/state";
import {StorageRequest, StorageSource} from "@cycle/storage";
import {RouterSource} from "cyclic-router";
import Stream from "xstream";
import dropRepeats from "xstream/extra/dropRepeats";
import {SocketIOSource} from "../../drivers/socketIODriver";
import type {NotificationEvent} from "../../drivers/notificationDriver";
import {Sound} from "../../drivers/soundDriver";
import {Order} from "../../models/order";
import {OrderHistory} from "../../models/orderHistory";
import {flattenStopOrders, ParentStopOrders} from "../../models/parentStopOrders";
import {Position} from "../../models/position";
import {BoardComponent, State as BoardComponentState} from "./board/index";
import {ExecutionsComponent, State as ExecutionsComponentState} from "./executions";
import "./index.styl";
import {intent} from "./intent";
import {model} from "./model";
import {OrderComponent, State as OrderComponentState} from "./order";
import {cancellationOutcomes} from "./order/history";
import {withMarketFillPreview} from "./order/marketFillPreview";
import {OrderRequestBatch} from "./order/request";
import type {OrderSubmissionState} from "./orderSubmissionState";
import {recentTrades} from "./recentTrades";
import {request} from "./request";
import {State as SummaryComponentState} from "./summary";
import {SummaryComponent} from "./summary";
import {view} from "./view";

export interface Sources {
    DOM: DOMSource;
    HTTP: HTTPSource;
    orderRequests: HTTPSource;
    orderSubmission: OrderSubmissionState;
    state: StateSource<State>;
    router: RouterSource;
    socket: SocketIOSource;
    storage: StorageSource;
}

export interface Sinks {
    DOM: Stream<VNode>;
    HTTP: Stream<RequestInput|null>;
    state: Stream<Reducer<State>>;
    router: Stream<void>;
    storage: Stream<StorageRequest>;
    notification?: Stream<NotificationEvent>;
    sound?: Stream<Sound>;
}

export interface State {
    canceledParentOrderIds?: ReadonlyMap<string, number>;
    currentPrice: number | null;
    histories: readonly OrderHistory[];
    orders: Order[];
    orderSigningError?: string;
    parentOrderClearError?: string;
    parentStopOrders: ParentStopOrders;
    position: Position;
    positionCredentialVersion?: number;
    positionExpiresAt?: number;
    positionStale: boolean;
    positionClose?: { id: symbol; size: number; settled: boolean; rejected?: boolean };
    price: number;
    boardComponentState?: BoardComponentState;
    executionsComponentState?: ExecutionsComponentState;
    orderComponentState?: OrderComponentState;
    summaryComponentState?: SummaryComponentState;
}

export const Trade = (
    sources: Sources, leaveTrade$ = Stream.never<void>(),
): Sinks => {
    const submission = sources.orderSubmission;
    const executionsComponent = isolate(ExecutionsComponent, { state: "executionsComponentState" })({
        ...sources,
        DOM: sources.DOM as MainDOMSource,
    }, leaveTrade$);
    const summaryComponent = isolate(SummaryComponent, {
        state: {
            get: (state: State) => state.summaryComponentState && {
                ...state.summaryComponentState,
                currentPrice: state.currentPrice,
                histories: state.histories,
                position: state.position,
            },
            set: (state: State, summaryComponentState: SummaryComponentState) => ({
                ...state,
                summaryComponentState,
            }),
        },
    })(sources);

    const boardComponent = isolate(BoardComponent, {
        state: {
            get: (state: State) => state.boardComponentState && {
                ...state.boardComponentState,
                currentPrice: state.currentPrice ?? 0,
                orders: state.orders,
                position: state.position,
                price: state.price,
                stopOrders: flattenStopOrders(state.parentStopOrders),
            },
            set: (state: State, boardComponentState: BoardComponentState) => ({
                ...state,
                boardComponentState,
                price: boardComponentState.price,
            }),
        },
    })(sources);

    const orderViewInputs$ = sources.state.stream.map((state) => ({
        order: state && orderState(state),
        book: state?.boardComponentState,
    }));
    const orderComponent = isolate(OrderComponent, {
        state: {
            get: orderState,
            set: (state: State, orderComponentState: OrderComponentState) => ({
                ...state,
                histories: orderComponentState.histories,
                orderComponentState,
                orders: orderComponentState.orders,
                price: orderComponentState.price,
            }),
        },
    })(sources, submission.isOrdering$, leaveTrade$, withMarketFillPreview(orderViewInputs$));
    (orderComponent.orderRequests as unknown as Stream<OrderRequestBatch>)
        .endWhen(leaveTrade$)
        .addListener({ next: submission.submit });

    const cancellationOutcome$ = cancellationOutcomes(sources.orderRequests);
    const actions = intent(sources, cancellationOutcome$);
    const reducer$ = model(actions, sources.socket.connected$);
    const marketTrades = recentTrades(sources, leaveTrade$);
    const view$ = view(boardComponent.DOM, summaryComponent.DOM, orderComponent.DOM, executionsComponent.DOM,
        marketTrades.DOM);
    const settledCloseId$ = sources.state.stream
        .map((state) => state?.positionClose?.settled ? state.positionClose.id : undefined)
        .startWith(undefined)
        .compose(dropRepeats())
        .remember();
    const request$ = request(actions, settledCloseId$);

    return {
        DOM: view$,
        HTTP: Stream.merge(request$, boardComponent.HTTP, summaryComponent.HTTP, orderComponent.HTTP,
            executionsComponent.HTTP, marketTrades.HTTP),
        notification: Stream.merge(
            actions.onMyExecutionCreated$.mapTo<NotificationEvent>("execution"),
            summaryComponent.notification || Stream.never(),
        ),
        router: Stream.never(),
        sound: Stream.merge(
            actions.onMyExecutionCreated$.mapTo<Sound>("execution"),
            summaryComponent.sound || Stream.never(),
        ),
        state: Stream.merge(
            reducer$,
            boardComponent.state,
            executionsComponent.state,
            summaryComponent.state,
            orderComponent.state,
        ) as Stream<Reducer<State>>,
        storage: Stream.merge(boardComponent.storage, orderComponent.storage),
    };
};

const orderState = (state: State): OrderComponentState | undefined =>
    state.orderComponentState && {
        ...state.orderComponentState,
        currentPrice: state.currentPrice ?? 0,
        histories: state.histories,
        orders: state.orders,
        orderSigningError: state.orderSigningError,
        parentOrderClearError: state.parentOrderClearError,
        positionCredentialVersion: state.positionCredentialVersion,
        positionExpiresAt: state.positionExpiresAt,
        positionStale: state.positionStale,
        parentStopOrders: state.parentStopOrders,
        position: state.position,
        price: state.price,
        positionClosePending: !!state.positionClose,
    };
