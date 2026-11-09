"use server";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, SESSION_TTL_SECONDS, createSessionToken, isValidUserKey } from "@/lib/session";

// Best-effort brute-force throttle (per server instance). Real protection is a long random key.
const failures: number[] = [];
const WINDOW_MS = 60_000;
const MAX_FAILURES = 5;

export interface LoginState { error?: string }

export async function login(_prev: LoginState, form: FormData): Promise<LoginState> {
  const now = Date.now();
  while (failures.length && now - failures[0]! > WINDOW_MS) failures.shift();
  if (failures.length >= MAX_FAILURES) return { error: "Too many attempts. Wait a minute." };

  const candidate = String(form.get("key") ?? "");
  if (!candidate || !(await isValidUserKey(candidate))) {
    failures.push(now);
    return { error: "That key isn't right." };
  }
  (await cookies()).set(SESSION_COOKIE, await createSessionToken(), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
  redirect("/");
}

export async function logout(): Promise<void> {
  (await cookies()).delete(SESSION_COOKIE);
  redirect("/login");
}
