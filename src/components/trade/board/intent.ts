import {MainDOMSource} from "@cycle/dom";
import {Stream} from "xstream";
import {loadNumber} from "../../../storage";
import {Sources} from "../index";

export interface Actions {
    onClickAsk$: Stream<BookRow>;
    onClickBid$: Stream<BookRow>;
    onClickGroupSizePlusButton$: Stream<null>;
    onClickGroupSizeMinusButton$: Stream<null>;
    onGroupSizeLoaded$: Stream<number>;
}

interface BookRow {
    price: number;
    groupedSize: number;
}

export const groupSizeStorageKey = "board-group-size";

export const intent = (sources: Sources): Actions => {
    const dom = sources.DOM as MainDOMSource;
    const onClickAsk$ = dom.select(".ask")
        .events("click")
        .map(readBookRow);

    const onClickBid$ = dom.select(".bid")
        .events("click")
        .map(readBookRow);

    const onClickGroupSizePlusButton$ = dom.select(".board-header").select(".plus")
        .events("click")
        .mapTo(null);

    const onClickGroupSizeMinusButton$ = dom.select(".board-header").select(".minus")
        .events("click")
        .mapTo(null);

    return {
        onClickAsk$,
        onClickBid$,
        onClickGroupSizeMinusButton$,
        onClickGroupSizePlusButton$,
        onGroupSizeLoaded$: loadNumber(sources.storage, groupSizeStorageKey),
    };
};

const readBookRow = (event: Event): BookRow => {
    const { price, groupedSize } = (event.currentTarget as HTMLElement).dataset;
    return { price: Number(price), groupedSize: Number(groupedSize) };
};
