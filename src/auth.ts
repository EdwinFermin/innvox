import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { z } from "zod";

import { getSupabaseAdminClient } from "@/lib/supabase/admin";

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

const authSecret =
  process.env.AUTH_SECRET ??
  (process.env.NODE_ENV === "development"
    ? "dev-insecure-secret-change-me"
    : undefined);

export const { handlers, signIn, signOut, auth } = NextAuth({
  secret: authSecret,
  trustHost: true,
  pages: {
    signIn: "/login",
  },
  session: {
    strategy: "jwt",
  },
  providers: [
    Credentials({
      name: "Email and Password",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      authorize: async (credentials) => {
        const parsed = loginSchema.safeParse(credentials);
        if (!parsed.success) {
          return null;
        }

        const { data: authData, error: authError } =
          await getSupabaseAdminClient().auth.signInWithPassword({
            email: parsed.data.email,
            password: parsed.data.password,
          });

        if (authError || !authData.user) {
          return null;
        }

        const uid = authData.user.id;
        const email = authData.user.email ?? parsed.data.email;

        // A client that has signed in sends the user's token instead of the
        // service_role key, and that token cannot read any table.
        const supabase = getSupabaseAdminClient();

        const [
          { data: profile, error: profileError },
          { data: branchRows, error: branchError },
        ] = await Promise.all([
          supabase
            .from("users")
            .select("name, avatar, type, created_at")
            .eq("id", uid)
            .maybeSingle(),
          supabase.from("user_branches").select("branch_id").eq("user_id", uid),
        ]);

        // Never guess the role or the branches: an empty list means "all".
        if (profileError || branchError) {
          console.error("[auth] profile lookup failed", profileError ?? branchError);
          return null;
        }

        // Having a Supabase account is not enough: only people an admin added
        // to the users table may enter.
        if (!profile) return null;

        const branchIds = branchRows?.map((r) => r.branch_id) ?? [];

        return {
          id: uid,
          email,
          name: profile.name ?? email.split("@")[0] ?? "Usuario",
          image: profile.avatar ?? "",
          role: profile.type === "ADMIN" ? "ADMIN" : profile.type === "ACCOUNTANT" ? "ACCOUNTANT" : "USER",
          branchIds,
        };
      },
    }),
  ],
  callbacks: {
    jwt: async ({ token, user }) => {
      if (user) {
        token.id = user.id;
        token.role = (user as { role?: "ADMIN" | "USER" | "ACCOUNTANT" }).role ?? "USER";
        token.branchIds = (user as { branchIds?: string[] }).branchIds ?? [];
      }

      return token;
    },
    session: async ({ session, token }) => {
      if (session.user) {
        session.user.id = (token.id as string) ?? "";
        session.user.role = (token.role as "ADMIN" | "USER" | "ACCOUNTANT") ?? "USER";
        session.user.branchIds = (token.branchIds as string[]) ?? [];
      }

      return session;
    },
  },
});
