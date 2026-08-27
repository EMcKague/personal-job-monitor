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
import type { DailyDigestEmailProps, EmailJob, SourceHealthTotals, UnhealthySource } from "./types";

const healthLabels: Array<[keyof SourceHealthTotals, string]> = [
  ["healthy", "Healthy"],
  ["warning", "Warning"],
  ["failing", "Failing"],
  ["unsupported", "Unsupported"],
  ["policy_blocked", "Policy blocked"],
  ["cost_blocked", "Cost blocked"],
  ["paused", "Paused"],
];

function DigestJobList({ title, jobs }: { title: string; jobs: EmailJob[] }) {
  if (jobs.length === 0) return null;
  return (
    <Section>
      <Heading as="h2">{title}</Heading>
      {jobs.map((job) => (
        <Text key={job.id}>
          <Link href={job.dashboardUrl}>
            {job.company} — {job.title}
          </Link>
          {` · ${job.locations.join(", ") || "Location not supplied"} · `}
          <Link href={job.applicationUrl}>Apply</Link>
        </Text>
      ))}
    </Section>
  );
}

function UnhealthySourceList({ sources }: { sources: UnhealthySource[] }) {
  if (sources.length === 0) return null;
  return (
    <Section>
      <Heading as="h2">Sources requiring attention</Heading>
      {sources.map((source) => (
        <Text key={source.dashboardUrl}>
          <Link href={source.dashboardUrl}>
            {source.company} — {source.source}
          </Link>
          {` · ${source.status.replaceAll("_", " ")}`}
          {source.diagnostics.length > 0 ? ` · ${source.diagnostics.join("; ")}` : ""}
        </Text>
      ))}
    </Section>
  );
}

export function DailyDigestEmail(props: DailyDigestEmailProps) {
  const newJobCount = props.applyNowJobs.length + props.goalJobs.length;
  return (
    <Html>
      <Head />
      <Preview>Daily job monitor digest for {props.window.denverLocalDate}</Preview>
      <Body style={{ backgroundColor: "#f6f7f9", color: "#172033", fontFamily: "sans-serif" }}>
        <Container
          style={{
            backgroundColor: "#ffffff",
            margin: "24px auto",
            maxWidth: "620px",
            padding: 28,
          }}
        >
          <Heading>Daily job digest</Heading>
          <Text>
            Window: {props.window.from} through {props.window.to}
          </Text>
          {newJobCount === 0 ? <Heading as="h2">No new jobs</Heading> : null}
          <DigestJobList title="New standard-company matches" jobs={props.applyNowJobs} />
          <DigestJobList title="New goal-company jobs" jobs={props.goalJobs} />
          <DigestJobList title="Jobs no longer active" jobs={props.inactivatedJobs} />
          <Hr />
          <Heading as="h2">Source health</Heading>
          {healthLabels.map(([status, label]) => (
            <Text key={status}>{`${label}: ${props.sourceHealth[status]}`}</Text>
          ))}
          <UnhealthySourceList sources={props.unhealthySources} />
          <Text>
            <Link href={props.dashboardUrl}>Dashboard: {props.dashboardUrl}</Link>
          </Text>
          <Text style={{ color: "#5f6b7a", fontSize: 13 }}>Generated {props.generatedAt}</Text>
        </Container>
      </Body>
    </Html>
  );
}

export async function renderDailyDigestEmail(props: DailyDigestEmailProps) {
  const component = createElement(DailyDigestEmail, props);
  const [html, text] = await Promise.all([
    render(component),
    render(component, { plainText: true }),
  ]);
  return { html, text };
}
