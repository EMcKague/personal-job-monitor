import { describe, expect, it } from "vitest";
import {
  jobEventType,
  matchCategory,
  qualificationConfidence,
  remoteStatus,
  type JobEventType,
  type MatchCategory,
  type QualificationConfidence,
  type RemoteStatus,
} from "./index";

describe("database enum public API", () => {
  it("exports runtime enums and their exact public union aliases together", () => {
    const remote: RemoteStatus[] = ["remote", "hybrid", "onsite", "unknown"];
    const confidence: QualificationConfidence[] = ["high", "medium", "low"];
    const events: JobEventType[] = ["discovered", "updated", "inactivated", "reactivated"];
    const matches: MatchCategory[] = ["apply_now", "goal", "excluded"];

    expect(remoteStatus.enumValues).toEqual(remote);
    expect(qualificationConfidence.enumValues).toEqual(confidence);
    expect(jobEventType.enumValues).toEqual(events);
    expect(matchCategory.enumValues).toEqual(matches);
  });
});
