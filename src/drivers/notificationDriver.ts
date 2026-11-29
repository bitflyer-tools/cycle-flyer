import Stream from "xstream";
import type {OrderStatus} from "../models/orderHistory";

type OrderOperation = "submission" | "cancellation";

export type NotificationEvent = "execution" | "price-alert" | {
    operation: OrderOperation;
    status: OrderStatus;
};

export const notificationsEnabledStorageKey = "notifications-enabled";

export const makeNotificationDriver = () => (notification$: Stream<NotificationEvent>) => {
    notification$
        .filter((_) => areNotificationsEnabled())
        .addListener({ next: notify });
};

export const areNotificationsEnabled = (): boolean => localStorage[notificationsEnabledStorageKey] === "true";

type Message = { title: string; body: string };

const messages: Record<"execution" | "price-alert", Message> = {
    execution: { title: "Execution", body: "Your order was executed." },
    "price-alert": { title: "Price alert", body: "Your price alert condition was met." },
};

const orderMessages: Record<OrderOperation, Record<OrderStatus, Message>> = {
    submission: {
        success: { title: "Order accepted", body: "bitFlyer accepted your order." },
        failed: { title: "Order rejected", body: "bitFlyer rejected your order submission." },
        unconfirmed: { title: "Order unconfirmed", body: "Check order history before submitting again." },
    },
    cancellation: {
        success: { title: "Cancellation confirmed", body: "bitFlyer confirmed your cancellation request." },
        failed: { title: "Cancellation rejected", body: "bitFlyer rejected your cancellation request." },
        unconfirmed: { title: "Cancellation unconfirmed", body: "Check order history before canceling again." },
    },
};

const notify = (event: NotificationEvent): void => {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") { return; }
    const { title, body } = typeof event === "string" ? messages[event] : orderMessages[event.operation][event.status];
    new Notification(title, { body });
};
