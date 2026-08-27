import { render } from "@react-email/render";
import { describe, expect, it } from "vitest";
import { ImmediateMatchesEmail } from "./immediate-matches-email";

const fixtureEmailJob = {
  id: "4f2b18f0-87f1-48d6-b2d0-ec91c32aa813",
  company: "Acme & Sons",
  title: "Software Engineer II",
  seniority: "mid-level",
  locations: ["Denver, CO", "Remote"],
  minimumRequirements: ["3+ years TypeScript", "Production PostgreSQL"],
  preferredQualifications: ["React Email experience"],
  compensation: "$135,000–$165,000 USD/year",
  applicationUrl: "https://jobs.example.com/software-engineer-ii",
  dashboardUrl: "https://monitor.example.com/jobs/4f2b18f0-87f1-48d6-b2d0-ec91c32aa813",
};

describe("ImmediateMatchesEmail", () => {
  it("renders every decision-useful job field in HTML and plain text", async () => {
    const component = (
      <ImmediateMatchesEmail generatedAt="2026-08-26T12:10:00Z" jobs={[fixtureEmailJob]} />
    );

    const [html, text] = await Promise.all([
      render(component),
      render(component, { plainText: true }),
    ]);

    expect(html).toContain("Acme &amp; Sons");
    expect(text).toContain("Acme & Sons");
    expect(text).toContain("SOFTWARE ENGINEER II");
    expect(text).toContain("MINIMUM REQUIREMENTS");
    expect(text).toContain("PREFERRED QUALIFICATIONS");
    expect(html).toContain("Software Engineer II");
    expect(html).toContain("Minimum requirements");
    expect(html).toContain("Preferred qualifications");
    for (const output of [html, text]) {
      expect(output).toContain("mid-level");
      expect(output).toContain("Denver, CO");
      expect(output).toContain("$135,000–$165,000 USD/year");
      expect(output).toContain(fixtureEmailJob.applicationUrl);
      expect(output).toContain(fixtureEmailJob.dashboardUrl);
    }
  });

  it("escapes user-controlled fields instead of injecting markup", async () => {
    const html = await render(
      <ImmediateMatchesEmail
        generatedAt="2026-08-26T12:10:00Z"
        jobs={[
          {
            ...fixtureEmailJob,
            title: '<script>alert("job")</script>',
            minimumRequirements: ['<img src=x onerror="alert(1)">'],
          },
        ]}
      />,
    );

    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });
});
