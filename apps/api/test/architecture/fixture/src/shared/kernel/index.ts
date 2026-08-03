// Stands in for the real shared/kernel: pure, dependency-free, importable by
// every layer including domain/.
export type Brand = string;

export const identity = (value: Brand): Brand => value;
