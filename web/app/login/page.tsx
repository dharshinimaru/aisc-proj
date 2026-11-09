import { LoginForm } from "./LoginForm";

export default function LoginPage() {
  return (
    <main className="shell">
      <h1>Nod</h1>
      <p className="muted">Founder access. Enter your user key.</p>
      <LoginForm />
    </main>
  );
}
