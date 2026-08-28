import * as cheerio from "cheerio";
import type { QualificationConfidence } from "./contracts";

const MINIMUM_HEADING = /^(minimum|required|basic|what you(?:'|’)ll need|requirements)/i;
const PREFERRED_HEADING = /^(preferred|nice to have|bonus|ideally|what sets you apart)/i;

export type QualificationSections = {
  minimum: string[];
  preferred: string[];
  confidence: QualificationConfidence;
};

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function headingRank(tagName: string): number {
  return Number.parseInt(tagName.slice(1), 10);
}

function addText(values: string[], text: string): void {
  const normalized = normalizeText(text);
  if (normalized && !values.includes(normalized)) values.push(normalized);
}

function qualificationGroup(headingText: string): "minimum" | "preferred" | null {
  if (MINIMUM_HEADING.test(headingText)) return "minimum";
  if (PREFERRED_HEADING.test(headingText)) return "preferred";
  return null;
}

export function extractQualifications(html: string): QualificationSections {
  const $ = cheerio.load(html, undefined, false);
  const minimum: string[] = [];
  const preferred: string[] = [];
  let hasMinimumHeading = false;
  let hasPreferredHeading = false;

  $("h1, h2, h3, h4, h5, h6").each((_, heading) => {
    const headingText = normalizeText($(heading).text());
    const group = qualificationGroup(headingText);
    if (!group) return;

    if (group === "minimum") hasMinimumHeading = true;
    else hasPreferredHeading = true;

    const destination = group === "minimum" ? minimum : preferred;
    const rank = headingRank(heading.tagName);
    $(heading)
      .nextAll()
      .each((_, sibling) => {
        if (/^h[1-6]$/.test(sibling.tagName)) {
          const siblingGroup = qualificationGroup(normalizeText($(sibling).text()));
          if (siblingGroup || headingRank(sibling.tagName) <= rank) return false;
        }

        if (sibling.tagName === "p" || sibling.tagName === "li")
          addText(destination, $(sibling).text());
        $(sibling)
          .find("li, p")
          .each((_, element) => addText(destination, $(element).text()));
      });
  });

  const confidence: QualificationConfidence =
    hasMinimumHeading && hasPreferredHeading
      ? "high"
      : hasMinimumHeading || hasPreferredHeading
        ? "medium"
        : "low";
  return { minimum, preferred, confidence };
}
