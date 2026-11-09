"use client";
import { useActionState } from "react";
import { login, type LoginState } from "./actions";

export function LoginForm() {
  const [state, action, pending] = useActionState<LoginState, FormData>(login, {});
  return (
    <form action={action} className="stack">
      <label htmlFor="key" className="sr">User key</label>
      <input id="key" name="key" type="password" placeholder="User key" autoComplete="current-password" autoFocus required />
      {state.error && <p role="alert" className="err">{state.error}</p>}
      <button className="primary" disabled={pending}>{pending ? "Checking…" : "Sign in"}</button>
    </form>
  );
}
