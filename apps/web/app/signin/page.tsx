import { signIn } from "../../src/auth";

async function signInWithGoogle() {
  "use server";
  await signIn("google", { redirectTo: "/" });
}

export default function SignInPage() {
  return (
    <main className="signin-shell">
      <section className="signin-card" aria-labelledby="signin-heading">
        <p className="eyebrow">Personal Job Monitor</p>
        <h1 id="signin-heading">Sign in to continue</h1>
        <p>This private dashboard is available only to its configured Google account.</p>
        <form action={signInWithGoogle}>
          <button type="submit">Continue with Google</button>
        </form>
      </section>
    </main>
  );
}
