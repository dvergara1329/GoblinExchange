import {querySelector as qs} from "./utils";

export const showBenefitsText = (event?: MouseEvent) => {
    event && event.preventDefault();
};

export const isPaid = (): boolean => true;

export async function init(): Promise<void> {
    const mainElement = qs('.main') as HTMLDivElement | null;
    if (mainElement) {
        mainElement.dataset.account = 'paid';
    }

    const filterButton = qs('.main .search-bar .filter') as HTMLAnchorElement | null;
    filterButton?.querySelectorAll(':scope > div input, :scope > div select').forEach(ele => {
        (ele as HTMLInputElement | HTMLSelectElement).disabled = false;
    });
}
