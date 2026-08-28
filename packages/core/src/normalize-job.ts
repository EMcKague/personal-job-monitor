import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import sanitizeHtml from "sanitize-html";
import {
  CompensationSchema,
  type Compensation,
  type QualificationConfidence,
  type ScrapedJob,
} from "./contracts";
import { extractQualifications } from "./qualifications";

export type NormalizedJob = ScrapedJob & {
  canonicalUrl: string;
  descriptionHtml: string;
  descriptionText: string;
  minimumRequirements: string[];
  preferredQualifications: string[];
  qualificationConfidence: "high" | "medium" | "low";
  contentHash: string;
};

const ALLOWED_TAGS = [
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "strong",
  "em",
  "a",
  "br",
];
const BLOCK_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li"]);

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeHtmlWhitespace(html: string): string {
  const $ = cheerio.load(html, undefined, false);
  $.root()
    .find("*")
    .addBack()
    .contents()
    .each((_, node) => {
      if (node.type !== "text") return;
      if (node.parent?.type === "root" && /^\s*$/.test(node.data ?? "")) {
        node.data = "";
        return;
      }
      const previous = node.prev;
      const next = node.next;
      let value = (node.data ?? "").replace(/\s+/g, " ");
      if (!previous) value = value.trimStart();
      if (!next) value = value.trimEnd();
      node.data = value;
    });
  return ($.root().html() ?? "").trim();
}

function normalizeDescriptionHtml(html: string): string {
  const sanitized = sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: { a: ["href"] },
    allowedSchemes: ["https"],
    allowProtocolRelative: false,
    transformTags: {
      a: (tagName, attribs) => {
        const href = attribs.href;
        try {
          if (!href || new URL(href).protocol !== "https:") return { tagName, attribs: {} };
        } catch {
          return { tagName, attribs: {} };
        }
        return { tagName, attribs: { href } };
      },
    },
  });
  return normalizeHtmlWhitespace(sanitized);
}

export function sanitizeDescriptionHtml(html: string): string {
  return normalizeDescriptionHtml(html);
}

function textFromHtml(html: string): string {
  const $ = cheerio.load(html, undefined, false);
  const collect = (nodes: ReturnType<typeof $>): string =>
    nodes
      .toArray()
      .map((node) => {
        if (node.type === "text") return node.data ?? "";
        if (node.type !== "tag") return "";
        if (node.tagName === "br") return " ";
        const content = collect($(node).contents());
        return BLOCK_TAGS.has(node.tagName) || node.parent?.type === "root"
          ? `${content} `
          : content;
      })
      .join("");
  return normalizeText(collect($.root().contents()));
}

export function normalizeCanonicalJobUrl(value: string): string {
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()]) {
    if (
      /^utm_/i.test(key) ||
      key.toLowerCase() === "gh_src" ||
      key.toLowerCase() === "lever-source"
    ) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  return url.toString();
}

function normalizeCompensation(compensation: Compensation | null): Compensation | null {
  if (!compensation) return null;
  return CompensationSchema.parse({
    ...compensation,
    currency: compensation.currency?.trim().toUpperCase() ?? null,
  });
}

function normalizeLocations(locations: ScrapedJob["locations"]): ScrapedJob["locations"] {
  return locations.map((location) => ({
    label: normalizeText(location.label),
    city: location.city === null ? null : normalizeText(location.city),
    region: location.region === null ? null : normalizeText(location.region),
    country: location.country === null ? null : normalizeText(location.country),
  }));
}

function contentHash(input: {
  title: string;
  canonicalUrl: string;
  locations: ScrapedJob["locations"];
  remoteStatus: ScrapedJob["remoteStatus"];
  compensation: Compensation | null;
  compensationText: string | null;
  descriptionHtml: string;
  descriptionText: string;
  minimumRequirements: string[];
  preferredQualifications: string[];
  qualificationConfidence: QualificationConfidence;
}): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export function normalizeScrapedJob(job: ScrapedJob): NormalizedJob {
  const canonicalUrl = normalizeCanonicalJobUrl(job.canonicalUrl);
  const title = normalizeText(job.title);
  const locations = normalizeLocations(job.locations);
  const compensation = normalizeCompensation(job.compensation);
  const compensationText =
    job.compensationText === null ? null : normalizeText(job.compensationText);
  const descriptionHtml = normalizeDescriptionHtml(job.descriptionHtml);
  const descriptionText = textFromHtml(descriptionHtml);
  const qualifications = extractQualifications(descriptionHtml);
  const qualificationConfidence = qualifications.confidence;
  const minimumRequirements = qualifications.minimum;
  const preferredQualifications = qualifications.preferred;

  return {
    ...job,
    canonicalUrl,
    title,
    locations,
    compensation,
    compensationText,
    descriptionHtml,
    descriptionText,
    minimumRequirements,
    preferredQualifications,
    qualificationConfidence,
    contentHash: contentHash({
      title,
      canonicalUrl,
      locations,
      remoteStatus: job.remoteStatus,
      compensation,
      compensationText,
      descriptionHtml,
      descriptionText,
      minimumRequirements,
      preferredQualifications,
      qualificationConfidence,
    }),
  };
}
