import {MainDOMSource} from "@cycle/dom";
import {HTTPSource, Response} from "@cycle/http";
import {Reducer, StateSource} from "@cycle/state";
import Stream from "xstream";
import dropRepeats from "xstream/extra/dropRepeats";
import sampleCombine from "xstream/extra/sampleCombine";
import {currentCredentialVersion} from "../../../credentials";
import {AccountRequest, isCurrentAccountRequest, unsignedRequests$} from "../../../drivers/httpDriver";
import {executionPageSize, getExecutions} from "../../../http";
import {executionColumns, view} from "./view";

export interface Execution {
    id: number;
    exec_date: string;
    side: string;
    price: number;
    size: number;
    child_order_acceptance_id: string;
}

export interface State {
    rows: Execution[];
    before?: number;
    loaded: boolean;
    loading: boolean;
    error?: string;
}

interface Sources {
    DOM: MainDOMSource;
    HTTP: HTTPSource;
    state: StateSource<State>;
}

type ExecutionRequest = AccountRequest & { executionRequestId: symbol };

export const initialState: State = { rows: [], loaded: false, loading: false };

export const ExecutionsComponent = ({DOM, HTTP, state}: Sources, leaveTrade$ = Stream.never<void>()) => {
    let requestId: symbol | undefined;
    const requests$ = Stream.merge(
        DOM.select(".refresh-executions").events("click").mapTo(false),
        DOM.select(".load-older-executions").events("click").mapTo(true),
    ).compose(sampleCombine(state.stream))
        .filter(([older, current]) => !current.loading && (!older || current.before !== undefined))
        .map(([older, current]): ExecutionRequest | null => {
            const request = getExecutions(older ? current.before : undefined);
            const credentialVersion = currentCredentialVersion();
            if (!request || credentialVersion === null) { return null; }
            requestId = Symbol("executions");
            return { ...request, executionRequestId: requestId, credentialVersion };
        });

    const isPending = (input: unknown): boolean => {
        const request = input as ExecutionRequest | undefined;
        return requestId !== undefined && request?.executionRequestId === requestId && isCurrentAccountRequest(request);
    };
    const responses$ = HTTP.select("executions")
        .filter(({ request }) => isPending(request))
        .map((response$) => {
            const request = response$.request as ExecutionRequest;
            const cursor = new URL(request.url).searchParams.get("before");
            return response$.map((response): Reducer<State> =>
                pageLoaded(readPage(response), cursor === null ? undefined : Number(cursor)))
                .replaceError((error) => Stream.of(loadFailed(errorMessage(error))))
                .filter(() => isPending(request));
        }).flatten();
    const signingFailures$ = unsignedRequests$
        .filter(isPending)
        .mapTo(loadFailed("Could not sign the executions request. Check your bitFlyer credentials in Setting."));

    const settled$ = Stream.merge(responses$, signingFailures$)
        .map((reducer) => {
            requestId = undefined;
            return reducer;
        });

    const scrollTop$ = Stream.merge(
        DOM.select(".executions-scroll").events("scroll", { passive: true })
            .map((event) => (event.target as HTMLElement).scrollTop),
        state.stream.filter(({ rows }) => rows.length === 0).mapTo(0),
    ).startWith(0).compose(dropRepeats());

    DOM.select(".export-executions-csv").events("click")
        .compose(sampleCombine(state.stream))
        .map(([, current]) => current.rows)
        .filter((rows) => rows.length > 0)
        .endWhen(leaveTrade$)
        .addListener({ next: (rows) => downloadCsv("executions.csv", toCsv(rows)) });

    return {
        DOM: Stream.combine(state.stream, scrollTop$).map(([current, scrollTop]) => view(current, scrollTop)),
        HTTP: requests$.filter((request) => request !== null),
        state: Stream.merge<Reducer<State>>(
            Stream.of<Reducer<State>>(() => initialState),
            requests$.map<Reducer<State>>((request) => request
                ? (current = initialState) => ({ ...current, loading: true, error: undefined })
                : loadFailed("Set an API key and secret in Setting to read executions.")),
            settled$,
        ),
    };
};

const pageLoaded = (page: Execution[], before?: number): Reducer<State> => (state = initialState) => {
    const rows = before === undefined ? [] : state.rows.slice();
    const seen = new Set<number>();
    const ordered = page.filter((row) => before === undefined || row.id < before)
        .sort((a, b) => b.id - a.id);
    ordered.forEach((row) => {
        if (seen.has(row.id)) { return; }
        rows.push(row);
        seen.add(row.id);
    });
    return {
        rows,
        before: page.length >= executionPageSize ? ordered[ordered.length - 1]?.id : undefined,
        loaded: true,
        loading: false,
    };
};

const readPage = (response: Response): Execution[] => {
    const page: unknown = JSON.parse(response.text);
    if (!Array.isArray(page) || !page.every((row) => row && Number.isSafeInteger(row.id) &&
        typeof row.exec_date === "string" && typeof row.side === "string" &&
        Number.isFinite(row.price) && Number.isFinite(row.size) &&
        typeof row.child_order_acceptance_id === "string")) {
        throw new Error("Invalid executions response.");
    }
    return page;
};

export const toCsv = (rows: Execution[]): string => {
    const lines = [executionColumns, ...rows.map((row) => [
        literalCsvText(row.exec_date), literalCsvText(row.side), String(row.price), String(row.size),
        literalCsvText(row.child_order_acceptance_id),
    ])];
    return lines.map((line) => line.map(csvField).join(",")).join("\r\n") + "\r\n";
};

const literalCsvText = (value: string): string =>
    /^(?:[\t\r\n]|\s*[=+@＝＋－＠-])/.test(value) ? "'" + value : value;

const csvField = (value: string): string =>
    /[",\r\n]/.test(value) ? `"${value.replace(/"/g, "\"\"")}"` : value;

export const downloadCsv = (filename: string, content: string): void => {
    const url = URL.createObjectURL(new Blob([content], { type: "text/csv" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
};

const loadFailed = (error: string): Reducer<State> => (state = initialState) => ({ ...state, error, loading: false });

const errorMessage = (error: any): string => {
    const status = error?.status ?? error?.response?.status;
    if (status === 401 || status === 403 ||
        /permission|access denied|not authorized/i.test(error?.response?.body?.error_message ?? "")) {
        return "Check your API key and secret in Setting and enable permission to read executions in bitFlyer.";
    }
    return "Could not load executions. Try again.";
};
