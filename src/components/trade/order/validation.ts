import {currentCredentialVersion} from "../../../credentials";
import {isValidOrderSize as meetsOrderSizeLimit} from "../../../models/order";
import {State} from "./index";

export const canClearOrders = (state: State): boolean =>
    !state.isOrdering && (state.orders.length > 0 || Object.keys(state.parentStopOrders).length > 0
        || Boolean(state.parentOrderClearError));

export const canClearPosition = (state: State): boolean =>
    !state.isOrdering && !state.positionClosePending && !state.positionStale
    && meetsOrderSizeLimit(Math.abs(state.position.size), state.accountType)
    && state.positionExpiresAt !== undefined && Date.now() < state.positionExpiresAt
    && state.positionCredentialVersion === currentCredentialVersion();

export const isValidOrderSize = (state: State): boolean =>
    meetsOrderSizeLimit(state.size, state.accountType);

export const isValidLimitOrder = (state: State): boolean =>
    isValidOrderSize(state) && isPositiveFinite(state.price);

export const isValidStopOrder = (state: State, side: "BUY" | "SELL"): boolean => {
    const { triggerPrice, currentPrice } = state;
    return isValidOrderSize(state)
        && isPositiveFinite(triggerPrice) && isPositiveFinite(currentPrice)
        && (side === "BUY" ? triggerPrice > currentPrice : triggerPrice < currentPrice);
};

export const isValidIFDOCOOrder = (state: State, side: "BUY" | "SELL"): boolean => {
    const { currentPrice, ifdocoOrder } = state;
    if (!isValidOrderSize(state) || !isPositiveFinite(currentPrice)
        || !ifdocoOrder.hasValidWidth() || !ifdocoOrder.hasValidRatio()) {
        return false;
    }

    const exitPrices = side === "BUY"
        ? [ifdocoOrder.buyProfitLine(currentPrice), ifdocoOrder.buyLossLine(currentPrice)]
        : [ifdocoOrder.sellProfitLine(currentPrice), ifdocoOrder.sellLossLine(currentPrice)];
    return exitPrices.every(isPositiveFinite);
};

const isPositiveFinite = (value: number): boolean =>
    Number.isFinite(value) && value > 0;
