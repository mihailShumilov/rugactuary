/** Pre-registered versions. Never mutate: changes create a new version (BUILD_SPEC §7). */
export const FEATURE_VERSION = "F1" as const;
export const LABEL_VERSION = "L1" as const;
export const MODEL_FORMAT = "rug-actuary-model/v1" as const;
export const HORIZON_DAYS = 7 as const;
export const DECISION_OFFSETS_H = [1, 6, 24, 72] as const;
export type DecisionOffsetH = (typeof DECISION_OFFSETS_H)[number];
