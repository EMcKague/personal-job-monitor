import type { Diagnostic } from "@job-monitor/core";
import { load } from "cheerio";
import type { SafeFetch } from "./safe-fetch";
import { parseStaticHtml, type StaticHtmlConfig } from "./static-html";

export type DetectionResult = {
  adapterType: "greenhouse" | "lever" | "ashby" | "static-html" | "playwright" | "unsupported";
  runtime: "vercel" | "github_actions";
  confidence: "high" | "medium" | "low";
  adapterConfig: Record<string, unknown>;
  diagnostics: Diagnostic[];
};

export type DetectSourceInput = {
  url: string;
  fetch: SafeFetch;
  staticConfig?: StaticHtmlConfig;
};

function knownAts(input: string): DetectionResult | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  const first = url.pathname.split("/").filter(Boolean)[0];
  if (first === undefined) return null;
  let value: string;
  try {
    value = decodeURIComponent(first).trim();
  } catch {
    return null;
  }
  if (value === "") return null;
  if (url.hostname === "boards.greenhouse.io" || url.hostname === "job-boards.greenhouse.io") {
    return supported("greenhouse", { boardToken: value });
  }
  if (url.hostname === "jobs.lever.co") return supported("lever", { site: value });
  if (url.hostname === "jobs.ashbyhq.com") return supported("ashby", { board: value });
  return null;
}

function supported(
  adapterType: "greenhouse" | "lever" | "ashby",
  adapterConfig: Record<string, unknown>,
): DetectionResult {
  return { adapterType, runtime: "vercel", confidence: "high", adapterConfig, diagnostics: [] };
}

function unsupported(
  diagnostic: Diagnostic,
  confidence: DetectionResult["confidence"] = "low",
): DetectionResult {
  return {
    adapterType: "unsupported",
    runtime: "vercel",
    confidence,
    adapterConfig: {},
    diagnostics: [diagnostic],
  };
}

function notice(category: Diagnostic["category"], message: string, retryable = false): Diagnostic {
  return { category, message, retryable };
}

function blockedEvidence(html: string, status: number): Diagnostic | null {
  const $ = load(html);
  const visibleRoot = $("body").clone();
  visibleRoot.find("script, style, noscript, template, [hidden], [aria-hidden='true']").remove();
  visibleRoot.find("[style]").each((_index, element) => {
    const declarations = ($(element).attr("style") ?? "").split(";");
    const hidden = declarations.some((declaration) =>
      /^(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))(?:\s*!important)?$/i.test(
        declaration.trim(),
      ),
    );
    if (hidden) $(element).remove();
  });
  const visible = visibleRoot.text().replace(/\s+/g, " ").slice(0, 20_000);
  const challengeHeadings = visibleRoot
    .find("h1, h2, [role='heading']")
    .toArray()
    .map((element) => $(element).text().replace(/\s+/g, " ").trim().slice(0, 500));
  const title = $("title").first().text().replace(/\s+/g, " ").trim().slice(0, 500);
  const isExactCaptchaHeading = (heading: string): boolean =>
    /^(?:captcha|human verification|verify (?:that )?you are human)$/i.test(heading);
  const isExactDenialHeading = (heading: string): boolean =>
    /^(?:access denied|403 forbidden|request blocked)$/i.test(heading);
  const exactCaptchaHeading =
    isExactCaptchaHeading(title) || challengeHeadings.some(isExactCaptchaHeading);
  const exactDenialHeading =
    isExactDenialHeading(title) || challengeHeadings.some(isExactDenialHeading);
  const captchaMarkup =
    $(
      ".g-recaptcha, .h-captcha, [data-sitekey], iframe[src*='recaptcha'], iframe[src*='hcaptcha'], #challenge-running, [data-cf-challenge]",
    ).length > 0;
  if (
    captchaMarkup ||
    /\b(?:please\s+)?(?:complete|solve)(?:\s+the)?\s+captcha\b/i.test(visible) ||
    /\bverify (?:that )?you are human\b/i.test(visible) ||
    exactCaptchaHeading
  ) {
    return notice(
      "captcha_detected",
      "The careers page requires human verification and cannot be automated.",
    );
  }
  if (
    /\bautomated access (?:is )?(?:prohibited|forbidden by (?:this |the )?site policy)\b/i.test(
      visible,
    )
  ) {
    return notice("policy_disallowed", "The careers page policy prohibits automated access.");
  }
  if (
    status === 401 ||
    status === 403 ||
    status === 451 ||
    exactDenialHeading ||
    /\b(?:access denied|request (?:has been )?blocked|automated access (?:is )?denied|403 forbidden)\b/i.test(
      visible,
    )
  ) {
    return notice("browser_blocked", "The careers page denied automated access.");
  }
  return null;
}

function javascriptShellEvidence(html: string): boolean {
  const $ = load(html);
  const roots = $("#__next, #root, #app, [data-reactroot]");
  if (roots.length === 0) return false;
  const rootsEmpty = roots
    .toArray()
    .some((root) => $(root).text().replace(/\s+/g, " ").trim().length < 20);
  if (!rootsEmpty) return false;
  return $("script[src]")
    .toArray()
    .some((script) => {
      const src = $(script).attr("src") ?? "";
      const type = $(script).attr("type") ?? "";
      return (
        /(?:\/_next\/static\/|\/(?:chunks?|assets?)\/).*(?:app|main|page|chunk|[a-f0-9]{6,}).*\.js(?:\?|$)/i.test(
          src,
        ) ||
        (type.toLowerCase() === "module" && /(?:app|main|page|chunk).*\.js(?:\?|$)/i.test(src))
      );
    });
}

function requestFailure(error: unknown): Diagnostic {
  const message = error instanceof Error ? error.message : "";
  if (message === "network timeout") {
    return notice("network_timeout", "The source classification request timed out.", true);
  }
  if (
    /public address|HTTPS URL|required|hostname did not resolve|resolved address/i.test(message)
  ) {
    return notice("policy_disallowed", "The source did not pass the public HTTPS policy.");
  }
  return notice("unexpected_error", "The source classification request failed unexpectedly.", true);
}

export async function detectSource(input: DetectSourceInput): Promise<DetectionResult> {
  const direct = knownAts(input.url);
  if (direct !== null) return direct;

  let response: Response;
  try {
    response = await input.fetch(input.url, {
      headers: { accept: "text/html,application/xhtml+xml" },
    });
  } catch (error) {
    return unsupported(requestFailure(error));
  }

  let html: string;
  try {
    html = await response.text();
  } catch {
    return unsupported(
      notice("unexpected_error", "The source classification response could not be read.", true),
    );
  }
  const blocked = blockedEvidence(html, response.status);
  if (blocked !== null) return unsupported(blocked, "high");
  if (!response.ok) {
    return unsupported(
      notice(
        response.status === 429 ? "rate_limited" : "http_error",
        `The source classification request returned HTTP ${response.status}.`,
        response.status === 408 || response.status === 429 || response.status >= 500,
      ),
    );
  }

  const finalUrl =
    typeof response.url === "string" && response.url !== "" ? response.url : input.url;
  const redirectedAts = knownAts(finalUrl);
  if (redirectedAts !== null) return redirectedAts;

  let parsed;
  try {
    parsed = parseStaticHtml({
      html,
      baseUrl: finalUrl,
      ...(input.staticConfig === undefined ? {} : { config: input.staticConfig }),
    });
  } catch {
    return unsupported(
      notice("payload_invalid", "The static selector configuration is invalid."),
      "high",
    );
  }
  if (parsed.jobs.length > 0) {
    return {
      adapterType: "static-html",
      runtime: "vercel",
      confidence: parsed.malformed ? "medium" : "high",
      adapterConfig: input.staticConfig ?? {},
      diagnostics: parsed.malformed
        ? [notice("markup_changed", "Some structured job markup was invalid.")]
        : [],
    };
  }
  if (javascriptShellEvidence(html)) {
    return {
      adapterType: "playwright",
      runtime: "github_actions",
      confidence: "medium",
      adapterConfig: {},
      diagnostics: [],
    };
  }
  return unsupported(notice("markup_changed", "No supported job-board strategy was detected."));
}
