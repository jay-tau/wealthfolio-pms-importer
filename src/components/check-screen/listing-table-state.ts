import type { MappingStatus } from "../../host/index.ts";

export const COLUMNS = ["Ticker", "Name", "Exchange", "ISIN"] as const;
export type Column = typeof COLUMNS[number];
export type FilterColumn = Column | "Status";
export type Sort = { column: FilterColumn; ascending: boolean } | undefined;
export type Filters = Partial<Record<FilterColumn, string[]>>;
export type ListingStatus = "locked" | "change" | "archived";

export const STATUSES = {
  locked: "Imported, so locked",
  change: "Can change",
  archived: "Check archived accounts",
} satisfies Record<ListingStatus, string>;
export const STATUS_ORDER = ["locked", "change", "archived"] as const;

export const listingStatus = (row: MappingStatus): ListingStatus =>
  row.locked ? "locked" : row.archiveReview ? "archived" : "change";

export const listingValue = (column: FilterColumn, row: MappingStatus): string => {
  if (column === "Ticker") return row.listing.symbol;
  if (column === "Name") return row.name ?? "";
  if (column === "Exchange") return row.listing.exchangeMic === "XBOM" ? "BSE" : "NSE";
  if (column === "ISIN") return row.isin;
  return listingStatus(row);
};

export const filterLabel = (column: FilterColumn, value: string) => {
  const status = STATUS_ORDER.find((status) => status === value);
  return column === "Status" && status ? STATUSES[status] : value || "(Blank)";
};

export function sortListings(rows: MappingStatus[], sort: Sort): MappingStatus[] {
  const column = sort?.column ?? "Ticker";
  const value = (row: MappingStatus) => column === "Status" ? STATUSES[listingStatus(row)] : listingValue(column, row);
  return [...rows].sort((a, b) =>
    (sort?.ascending === false ? -1 : 1) * value(a).localeCompare(value(b)) || a.isin.localeCompare(b.isin));
}

export const cycleSort = (sort: Sort, column: FilterColumn): Sort =>
  sort?.column === column ? sort.ascending ? { column, ascending: false } : undefined : { column, ascending: true };

export function listingValues(column: FilterColumn, rows: MappingStatus[]) {
  // Counts cover all listings, not only the rows matching other filters.
  const counts = new Map<string, number>();
  if (column === "Status") for (const status of STATUS_ORDER) counts.set(status, 0);
  for (const row of rows) {
    const value = listingValue(column, row);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts].map(([value, count]) => ({ value, count, label: filterLabel(column, value) })).sort((a, b) =>
    column === "Status" ? STATUS_ORDER.findIndex((status) => status === a.value) - STATUS_ORDER.findIndex((status) => status === b.value) : a.label.localeCompare(b.label));
}

export const matchesFilters = (row: MappingStatus, filters: Filters) =>
  (Object.entries(filters) as [FilterColumn, string[] | undefined][]).every(([column, values]) =>
    values === undefined || values.includes(listingValue(column, row)));

export function setFilter(filters: Filters, column: FilterColumn, values: string[] | undefined): Filters {
  const next = { ...filters };
  if (values === undefined) delete next[column];
  else next[column] = values;
  return next;
}

export function toggleFilter(filters: Filters, column: FilterColumn, value: string, available: string[]): Filters {
  const selected = new Set(filters[column] ?? available);
  if (selected.has(value)) selected.delete(value);
  else selected.add(value);
  const next = [...selected];
  return setFilter(filters, column, available.length > 0 && available.length === next.length && available.every((v) => selected.has(v)) ? undefined : next);
}

export function filterSelection(selected: string[] | undefined, displayed: string[]) {
  const checked = displayed.length > 0 && (selected === undefined || displayed.every((value) => selected.includes(value)));
  const some = selected === undefined ? displayed.length > 0 : displayed.some((value) => selected.includes(value));
  return { checked, indeterminate: some && !checked };
}

export function toggleFilterAll(filters: Filters, column: FilterColumn, available: string[], displayed: string[], searching: boolean): Filters {
  if (!displayed.length) return filters;
  const selected = filters[column];
  const { checked } = filterSelection(selected, displayed);
  if (!searching) return setFilter(filters, column, checked ? [] : displayed.some((value) => !available.includes(value)) ? displayed : undefined);
  const current = new Set(selected ?? available);
  for (const value of displayed) {
    if (checked) current.delete(value);
    else current.add(value);
  }
  return setFilter(filters, column, available.length > 0 && available.length === current.size && available.every((value) => current.has(value)) ? undefined : [...current]);
}

export const filterChip = (column: FilterColumn, values: string[]) =>
  `${column}: ${values.length === 1 ? filterLabel(column, values[0]) : `${values.length} selected`}`;
