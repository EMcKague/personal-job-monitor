function safeOwner(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 39 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(value) &&
    !value.includes("--")
  );
}

function safeRepository(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 100 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(value) &&
    value !== "." &&
    value !== ".."
  );
}

export function githubWorkflowUrl(owner?: string, repository?: string): string | null {
  if (!owner || !repository || !safeOwner(owner) || !safeRepository(repository)) return null;
  return `https://github.com/${owner}/${repository}/actions/workflows/browser-scan.yml`;
}

export function BrowserScanInstructions({
  sourceId,
  repositoryOwner,
  repositorySlug,
}: {
  sourceId: string;
  repositoryOwner?: string | undefined;
  repositorySlug?: string | undefined;
}) {
  const workflow = githubWorkflowUrl(repositoryOwner, repositorySlug);
  return (
    <section className="instruction-card" aria-labelledby="browser-scan-heading">
      <h2 id="browser-scan-heading">Run this browser source manually</h2>
      <p>Browser sources run in GitHub Actions. Use the workflow input to scan only this source.</p>
      <p className="copy-row">
        <span>Source UUID</span>
        <code>{sourceId}</code>
      </p>
      {workflow ? (
        <>
          <p>Open the workflow, choose “Run workflow,” and enter this source UUID.</p>
          <a
            className="button secondary-button"
            href={workflow}
            target="_blank"
            rel="noreferrer noopener"
          >
            Open browser scan workflow
          </a>
        </>
      ) : (
        <p>
          Open your repository on GitHub, then choose Actions → Browser job-board scan → Run
          workflow. Enter the source UUID above.
        </p>
      )}
    </section>
  );
}
