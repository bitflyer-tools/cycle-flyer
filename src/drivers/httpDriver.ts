import {HTTPSource, RequestInput, RequestOptions, Response} from "@cycle/http";
import {MainHTTPSource} from "@cycle/http/lib/cjs/MainHTTPSource";
import {createResponse$, optionsToSuperagent} from "@cycle/http/lib/cjs/http-driver";
import type {SuperAgentRequest} from "superagent";
import Stream from "xstream";
import flattenConcurrently from "xstream/extra/flattenConcurrently";
import {currentCredentialVersion, signRest} from "../credentials";

export interface AccountRequest extends RequestOptions {
    credentialVersion?: number;
    cancelled?: () => boolean;
}

export const isCurrentAccountRequest = (request: Pick<AccountRequest, "credentialVersion"> | undefined): boolean =>
    request?.credentialVersion !== undefined && request.credentialVersion === currentCredentialVersion();

export const unsignedRequests$ = Stream.create<RequestInput>();

export const makeSignedHTTPDriver = () => {
    const driver = makeHTTPDriver();
    return (requests$: Stream<RequestInput | null>, name?: string) => driver(
        requests$
            .map((request) => Stream.fromPromise(authorizeRequest(request).then((authorized) => {
                const accountRequest = authorized as AccountRequest | null;
                const stale = accountRequest?.credentialVersion !== undefined && !isCurrentAccountRequest(accountRequest);
                if (request && (!authorized || stale)) { unsignedRequests$.shamefullySendNext(request); }
                return stale ? null : authorized;
            })))
            .compose(flattenConcurrently),
        name,
    );
};

export const authorizeRequest = async (request: RequestInput | null): Promise<RequestInput | null> => {
    const origin = "https://api.bitflyer.jp";
    if (!request || typeof request === "string" || !request.url.startsWith(origin + "/v1/me/")) {
        return request;
    }

    const version = currentCredentialVersion();
    const expectedVersion = (request as AccountRequest).credentialVersion;
    if (version === null) { return null; }
    const cancelled = () => version !== currentCredentialVersion()
        || (expectedVersion !== undefined && expectedVersion !== version)
        || (request as AccountRequest).cancelled?.() === true;
    if (cancelled()) { return null; }

    try {
        const body = request.send || "";
        const method = request.method || "GET";
        const headers = typeof body === "string"
            ? await signRequest(method, request.url.slice(origin.length), body, request.category)
            : null;
        if (!cancelled() && headers) {
            const authorized: AccountRequest = {
                ...request,
                credentialVersion: version,
                headers: Object.assign({}, request.headers, headers),
            };
            return authorized;
        }
    } catch {
        // eslint-disable-next-line no-console
        console.error("Unable to sign the bitFlyer request.");
    }
    return null;
};

const signingDeadlineMs = 15_000;
const signingDeadlineReadCategories = new Set(["parent-orders", "parent-orders-page", "parent-order", "executions"]);
const requestDeadlineMs = 10_000;
const pollDeadlineMs = 15_000;
const accountPollCategories = new Set(["orders", "positions", "collateral"]);
const pendingPollSignatures = new Set<string>();

export const makeHTTPDriver = (deadlineMs = requestDeadlineMs) =>
    (requests$: Stream<RequestInput | null>, name = "HTTP"): HTTPSource => {
        const responses$ = requests$
            .filter((input): input is RequestInput => input !== null)
            .map((input) => responseStream(typeof input === "string" ? { url: input } : input, deadlineMs));
        responses$.addListener({});
        return new MainHTTPSource(responses$, name);
    };

export const isWriteDeadlineError = (error: any): boolean =>
    error?.code === "ECONNABORTED" && error.errno === "ETIME";

const signRequest = (method: string, path: string, body: string, category?: string) => {
    const normalizedMethod = method.toUpperCase();
    if (normalizedMethod === "GET" && category && accountPollCategories.has(category)) {
        return signAccountPoll(category, method, path, body);
    }
    const signature = signRest(method, path, body);
    const isParentOrderList = normalizedMethod === "GET" && path.split("?", 1)[0] === "/v1/me/getparentorders";
    return normalizedMethod === "POST" || isParentOrderList || signingDeadlineReadCategories.has(category ?? "")
        ? signWithDeadline(signature)
        : signature;
};

const signAccountPoll = (category: string, method: string, path: string, body: string) => {
    if (pendingPollSignatures.has(category)) { return null; }
    pendingPollSignatures.add(category);
    // Electron IPC cannot be cancelled, so retain the slot until the bridge settles.
    const signature = signRest(method, path, body).finally(() => pendingPollSignatures.delete(category));
    return signWithDeadline(signature);
};

const signWithDeadline = async (signature: ReturnType<typeof signRest>) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const expiry = new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), signingDeadlineMs);
    });
    try {
        return await Promise.race([signature, expiry]);
    } finally {
        clearTimeout(timeout);
    }
};

const responseStream = (options: RequestOptions, deadlineMs: number) => {
    const method = options.method?.toUpperCase() ?? "GET";
    const isWrite = method === "POST";
    const isPeriodicRead = method === "GET" && (options.category === "status" || accountPollCategories.has(options.category ?? ""));
    const deadline = isWrite || options.category === "executions" || options.category === "recent-trades"
        ? deadlineMs
        : isPeriodicRead ? pollDeadlineMs : undefined;
    const response$ = deadline === undefined ? createResponse$(options) : responseWithDeadline(options, deadline);
    const remembered$ = Object.assign(response$.remember(), { request: options });
    if (!options.lazy || isWrite) remembered$.addListener({});
    return remembered$;
};

const responseWithDeadline = (options: RequestOptions, deadlineMs: number): Stream<Response> =>
    Stream.fromPromise(new Promise<Response>((resolve, reject) => {
        const request: SuperAgentRequest = optionsToSuperagent(options);
        request.timeout({ deadline: deadlineMs }).end((error, response) => {
            if (error) {
                reject(error);
                return;
            }
            resolve(Object.assign(response, { request: options }));
        });
    }));
