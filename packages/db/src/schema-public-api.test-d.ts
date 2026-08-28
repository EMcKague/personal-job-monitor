import type { JobEventType, MatchCategory, QualificationConfidence, RemoteStatus } from "./index";

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2
    ? true
    : false;
type Assert<Value extends true> = Value;

export type RemoteStatusContract = Assert<
  Equal<RemoteStatus, "remote" | "hybrid" | "onsite" | "unknown">
>;
export type QualificationConfidenceContract = Assert<
  Equal<QualificationConfidence, "high" | "medium" | "low">
>;
export type JobEventTypeContract = Assert<
  Equal<JobEventType, "discovered" | "updated" | "inactivated" | "reactivated">
>;
export type MatchCategoryContract = Assert<Equal<MatchCategory, "apply_now" | "goal" | "excluded">>;
