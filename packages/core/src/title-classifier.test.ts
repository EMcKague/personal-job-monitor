import { describe, expect, it } from "vitest";
import { classifyMatch, classifyTitle } from "./title-classifier";

describe("classifyTitle", () => {
  it.each([
    ["Software Engineer II", "software-engineer", "mid"],
    ["Software Development Engineer II", "software-development-engineer", "mid"],
    ["Senior Web Developer", "web-developer", "senior"],
    ["Principal Front-End Engineer", "frontend-engineer", "principal"],
    ["Full Stack Developer", "fullstack-developer", "unknown"],
  ] as const)("includes %s", (title, family, seniority) => {
    expect(classifyTitle(title)).toMatchObject({ included: true, family, seniority });
  });

  it.each([
    "Engineering Manager",
    "Software Engineer Intern",
    "QA Automation Engineer",
    "Software Engineer - Test Automation",
    "Software Developer in Test",
    "Senior Solutions Engineer",
    "Machine Learning Engineer",
  ])("excludes %s", (title) => {
    expect(classifyTitle(title).included).toBe(false);
  });

  it("uses company kind only after the title matches", () => {
    expect(classifyMatch("Software Developer", "standard").category).toBe("apply_now");
    expect(classifyMatch("Software Developer", "goal").category).toBe("goal");
  });
});
