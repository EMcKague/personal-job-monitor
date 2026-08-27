import { SourceForm } from "../../../../components/source-form";
import { requireAdmin } from "../../../../src/auth";
import { createSourceAction } from "../actions";

export default async function NewSourcePage() {
  await requireAdmin();

  return (
    <div className="page-stack narrow-page">
      <header className="page-header">
        <div>
          <p className="eyebrow">Source onboarding</p>
          <h1>Add a career source</h1>
          <p>
            Enter a public HTTPS career URL. The monitor validates its destination and safely
            detects the best supported adapter before saving it.
          </p>
        </div>
      </header>
      <SourceForm action={createSourceAction} />
    </div>
  );
}
