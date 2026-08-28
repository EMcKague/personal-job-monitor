import type { CompanyKind } from "./contracts";

export type TitleClassification = {
  included: boolean;
  family: string | null;
  seniority: "junior" | "mid" | "senior" | "staff" | "principal" | "lead" | "unknown";
  reasons: string[];
};

export type MatchClassification = TitleClassification & {
  category: "apply_now" | "goal" | "excluded";
};

const EXCLUSIONS = [
  ["manager", /\b(manager|director|vice president|vp)\b/i],
  ["internship", /\b(intern|internship)\b/i],
  [
    "qa-test",
    /\b(qa|quality assurance|test engineer|sdet|test automation|developer in test|engineer in test)\b/i,
  ],
  ["data-ml", /\b(data engineer|machine learning engineer|ml engineer)\b/i],
  ["security", /\bsecurity engineer\b/i],
  ["solutions-sales-support", /\b(solutions|sales|support) engineer\b/i],
] as const;

const FAMILIES = [
  ["software-development-engineer", /\bsoftware development engineer\b/i],
  ["software-engineer", /\bsoftware engineer\b/i],
  ["software-developer", /\bsoftware developer\b/i],
  ["web-engineer", /\bweb (?:development )?engineer\b/i],
  ["web-developer", /\bweb developer\b/i],
  ["frontend-engineer", /\b(front[ -]?end) engineer\b/i],
  ["frontend-developer", /\b(front[ -]?end) developer\b/i],
  ["backend-engineer", /\b(back[ -]?end) engineer\b/i],
  ["backend-developer", /\b(back[ -]?end) developer\b/i],
  ["fullstack-engineer", /\b(full[ -]?stack) engineer\b/i],
  ["fullstack-developer", /\b(full[ -]?stack) developer\b/i],
  ["application-engineer", /\bapplication engineer\b/i],
  ["application-developer", /\bapplication developer\b/i],
] as const;

const SENIORITIES = [
  ["principal", /\bprincipal\b/i],
  ["staff", /\bstaff\b/i],
  ["lead", /\blead\b/i],
  ["senior", /\b(senior|sr)\b/i],
  ["junior", /\b(junior|jr)\b/i],
  ["mid", /\b(mid|ii|iii)\b/i],
] as const;

function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

export function classifyTitle(title: string): TitleClassification {
  const normalizedTitle = normalizeTitle(title);
  const reasons = [`normalized:${normalizedTitle}`];
  const exclusion = EXCLUSIONS.find(([, pattern]) => pattern.test(normalizedTitle));

  if (exclusion) {
    reasons.push(`excluded:${exclusion[0]}`);
    return { included: false, family: null, seniority: "unknown", reasons };
  }

  const family = FAMILIES.find(([, pattern]) => pattern.test(normalizedTitle));
  if (!family) {
    reasons.push("excluded:no-included-family");
    return { included: false, family: null, seniority: "unknown", reasons };
  }

  const seniority =
    SENIORITIES.find(([, pattern]) => pattern.test(normalizedTitle))?.[0] ?? "unknown";
  reasons.push(`included:${family[0]}`, `seniority:${seniority}`);

  return { included: true, family: family[0], seniority, reasons };
}

export function classifyMatch(title: string, companyKind: CompanyKind): MatchClassification {
  const classification = classifyTitle(title);
  if (!classification.included) {
    return { ...classification, category: "excluded" };
  }

  const category = companyKind === "goal" ? "goal" : "apply_now";
  return {
    ...classification,
    category,
    reasons: [...classification.reasons, `company-kind:${companyKind}`, `category:${category}`],
  };
}
