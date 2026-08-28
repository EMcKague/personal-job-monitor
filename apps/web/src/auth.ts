import NextAuth, { type NextAuthConfig, type NextAuthResult } from "next-auth";
import Google from "next-auth/providers/google";
import { redirect } from "next/navigation";
import { createE2eServerRuntime } from "./server/e2e-runtime";
import { canGoogleProfileSignIn } from "./server/http/authorization";

export const authConfig: NextAuthConfig = {
  providers: [Google],
  session: { strategy: "jwt" },
  pages: { signIn: "/signin" },
  callbacks: {
    signIn({ profile }) {
      return canGoogleProfileSignIn(profile, process.env.ADMIN_EMAIL ?? "");
    },
  },
};

const nextAuth: NextAuthResult = NextAuth(authConfig);

export const auth: NextAuthResult["auth"] = nextAuth.auth;
export const handlers: NextAuthResult["handlers"] = nextAuth.handlers;
export const signIn: NextAuthResult["signIn"] = nextAuth.signIn;
export const signOut: NextAuthResult["signOut"] = nextAuth.signOut;

export async function requireAdmin() {
  const session = createE2eServerRuntime(process.env)?.adminSession ?? (await auth());
  if (
    !session?.user?.email ||
    !canGoogleProfileSignIn(
      { email: session.user.email, email_verified: true },
      process.env.ADMIN_EMAIL ?? "",
    )
  ) {
    redirect("/signin");
  }
  return session;
}
