import { describe, expect, it } from "vitest";
import { extractQualifications } from "./qualifications";

describe("extractQualifications", () => {
  it("separates explicit minimum and preferred sections", () => {
    const result = extractQualifications(`
      <h2>Minimum Qualifications</h2><ul><li>3 years TypeScript</li></ul>
      <h2>Preferred Qualifications</h2><ul><li>Postgres experience</li></ul>
    `);
    expect(result).toEqual({
      minimum: ["3 years TypeScript"],
      preferred: ["Postgres experience"],
      confidence: "high",
    });
  });

  it("does not invent sections from unheaded prose", () => {
    expect(extractQualifications("<p>Come build useful software.</p>")).toEqual({
      minimum: [],
      preferred: [],
      confidence: "low",
    });
  });

  it("does not collect a nested preferred section as a minimum requirement", () => {
    expect(
      extractQualifications(`
        <h2>Minimum Qualifications</h2><ul><li>TypeScript</li></ul>
        <h3>Preferred Qualifications</h3><ul><li>Postgres</li></ul>
      `),
    ).toEqual({
      minimum: ["TypeScript"],
      preferred: ["Postgres"],
      confidence: "high",
    });
  });

  it("collects ordered, deduplicated text until a heading of equal or higher rank", () => {
    expect(
      extractQualifications(`
        <h2>Requirements</h2>
        <p>Build reliable services.</p>
        <ul><li>TypeScript</li><li>TypeScript</li><li>Postgres</li></ul>
        <h3>Team details</h3><p>Collaborative group.</p>
        <h2>About the role</h2><p>Not a requirement.</p>
      `),
    ).toEqual({
      minimum: ["Build reliable services.", "TypeScript", "Postgres", "Collaborative group."],
      preferred: [],
      confidence: "medium",
    });
  });
});
