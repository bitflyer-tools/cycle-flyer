import {AccountType, defaultAccountType, isValidOrderSize} from "./order";

export interface TwapOrder {
    error?: string;
    interval: number;
    remaining: number;
    scheduleId?: symbol;
    slices: number;
    totalSlices: number;
}

const maximumTimerDelay = 2 ** 31 - 1;
export const millisecondsPerSecond = 1000;
export const minimumTwapInterval = 1 / millisecondsPerSecond;
export const maximumTwapInterval = maximumTimerDelay / millisecondsPerSecond;

export const defaultTwapOrder: TwapOrder = { interval: 60, remaining: 0, slices: 5, totalSlices: 0 };

export const twapIntervalMilliseconds = (interval: number): number | undefined => {
    const delay = Math.round(interval * millisecondsPerSecond);
    return delay >= 1 && delay <= maximumTimerDelay && delay / millisecondsPerSecond === interval
        ? delay
        : undefined;
};

export const isValidTwapInterval = (interval: number): boolean => twapIntervalMilliseconds(interval) !== undefined;

export const allocateSlices = (size: number, slices: number) => {
    if (!Number.isFinite(size) || size <= 0 || !Number.isInteger(slices) || slices <= 0) {
        return { baseSize: 0, largerSize: 0, largerCount: 0 };
    }
    const units = orderUnits(size);
    const count = BigInt(slices);
    const baseUnits = units / count;
    return {
        baseSize: sizeFromUnits(baseUnits),
        largerSize: sizeFromUnits(baseUnits + BigInt(1)),
        largerCount: Number(units % count),
    };
};

export const isRunning = (twap: TwapOrder): boolean => twap.remaining > 0;

export const canStart = (twap: TwapOrder, size: number, accountType: AccountType = defaultAccountType): boolean => {
    if (isRunning(twap) || !Number.isInteger(twap.slices) || twap.slices <= 0 || !isValidTwapInterval(twap.interval)) {
        return false;
    }
    const { baseSize, largerSize, largerCount } = allocateSlices(size, twap.slices);
    return isValidOrderSize(baseSize, accountType) && (largerCount === 0 || isValidOrderSize(largerSize, accountType));
};

const orderPrecision = 8;

const sizeFromUnits = (units: bigint): number => Number(`${units}e-${orderPrecision}`);

const orderUnits = (size: number): bigint => {
    const [coefficient, exponent = "0"] = size.toString().split("e");
    const [whole, fraction = ""] = coefficient.split(".");
    const digits = whole + fraction;
    const unitDigits = whole.length + Number(exponent) + orderPrecision;
    if (unitDigits <= 0) { return BigInt(0); }
    return BigInt(digits.slice(0, unitDigits) + "0".repeat(Math.max(0, unitDigits - digits.length)));
};
