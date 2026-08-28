import {
  Body,
  Container,
  Head,
  Heading,
  Hr,
  Html,
  Link,
  Preview,
  Section,
  Text,
} from "@react-email/components";
import { render } from "@react-email/render";
import { createElement } from "react";
import type { EmailJob, ImmediateMatchesEmailProps } from "./types";

const bodyStyle = {
  backgroundColor: "#f6f7f9",
  color: "#172033",
  fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
};
const containerStyle = {
  backgroundColor: "#ffffff",
  margin: "24px auto",
  maxWidth: "620px",
  padding: "28px",
};
const mutedStyle = { color: "#5f6b7a", fontSize: "13px" };

function List({ items, empty }: { items: string[]; empty: string }) {
  return <Text>{items.length === 0 ? empty : items.map((item) => `• ${item}`).join("\n")}</Text>;
}

function JobEntry({ job }: { job: EmailJob }) {
  return (
    <Section>
      <Heading as="h2">{job.title}</Heading>
      <Text>
        {job.company}
        {job.seniority ? ` · ${job.seniority}` : ""}
      </Text>
      <Text>{job.locations.length > 0 ? job.locations.join(" · ") : "Location not supplied"}</Text>
      {job.compensation ? <Text>{job.compensation}</Text> : null}
      <Heading as="h3">Minimum requirements</Heading>
      <List items={job.minimumRequirements} empty="Not specified" />
      <Heading as="h3">Preferred qualifications</Heading>
      <List items={job.preferredQualifications} empty="Not specified" />
      <Text>
        <Link href={job.applicationUrl}>Apply: {job.applicationUrl}</Link>
      </Text>
      <Text>
        <Link href={job.dashboardUrl}>Dashboard: {job.dashboardUrl}</Link>
      </Text>
      <Hr />
    </Section>
  );
}

export function ImmediateMatchesEmail({ generatedAt, jobs }: ImmediateMatchesEmailProps) {
  return (
    <Html>
      <Head />
      <Preview>{`${jobs.length} new job match${jobs.length === 1 ? "" : "es"}`}</Preview>
      <Body style={bodyStyle}>
        <Container style={containerStyle}>
          <Heading>New apply-now matches</Heading>
          <Text style={mutedStyle}>Generated {generatedAt}</Text>
          {jobs.map((job) => (
            <JobEntry key={job.id} job={job} />
          ))}
        </Container>
      </Body>
    </Html>
  );
}

export async function renderImmediateMatchesEmail(props: ImmediateMatchesEmailProps) {
  const component = createElement(ImmediateMatchesEmail, props);
  const [html, text] = await Promise.all([
    render(component),
    render(component, { plainText: true }),
  ]);
  return { html, text };
}
