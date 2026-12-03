import {StopOrder} from "./stopOrder";

export interface ParentStopOrders {
    [parentOrderId: string]: StopOrder[];
}

export const stopOrdersOf = (parentOrder: any): StopOrder[] =>
    (parentOrder.parameters || [])
        .filter((parameter: any) => parameter.condition_type === "STOP" || parameter.condition_type === "STOP_LIMIT")
        .map((parameter: any) => new StopOrder(parameter));

export const putParentOrders = (parentStopOrders: ParentStopOrders, parentOrders: { parent_order_id: string }[]): ParentStopOrders => {
    let updated: ParentStopOrders | undefined;
    parentOrders.forEach((order) => {
        const id = order.parent_order_id;
        if (!Object.prototype.hasOwnProperty.call(parentStopOrders, id)) { return; }
        updated ??= { ...parentStopOrders };
        updated[id] = stopOrdersOf(order);
    });
    return updated ?? parentStopOrders;
};

export const clearParentOrderDetails = (parentStopOrders: ParentStopOrders, ids: string[]): ParentStopOrders => {
    const cleared: ParentStopOrders = Object.create(null);
    ids.forEach((id) => {
        if (Object.prototype.hasOwnProperty.call(parentStopOrders, id) && parentStopOrders[id].length > 0) {
            cleared[id] = [];
        }
    });
    return Object.keys(cleared).length > 0 ? { ...parentStopOrders, ...cleared } : parentStopOrders;
};

export const retainActive = (parentStopOrders: ParentStopOrders, activeParentOrders: { parent_order_id: string }[]): ParentStopOrders => {
    const retained: ParentStopOrders = Object.create(null);
    let added = false;
    activeParentOrders.forEach(({ parent_order_id: id }) => {
        const detail = Object.prototype.hasOwnProperty.call(parentStopOrders, id) ? parentStopOrders[id] : undefined;
        retained[id] = detail ?? [];
        added ||= detail === undefined;
    });
    return !added && Object.keys(retained).length === Object.keys(parentStopOrders).length
        ? parentStopOrders
        : { ...retained };
};

export const flattenStopOrders = (parentStopOrders: ParentStopOrders): StopOrder[] => {
    const cached = flattenedStopOrders.get(parentStopOrders);
    if (cached) { return cached; }

    const orders: StopOrder[] = [];
    Object.keys(parentStopOrders).forEach((id) => {
        parentStopOrders[id].forEach((order) => orders.push(order));
    });
    flattenedStopOrders.set(parentStopOrders, orders);
    return orders;
};

const flattenedStopOrders = new WeakMap<ParentStopOrders, StopOrder[]>();
