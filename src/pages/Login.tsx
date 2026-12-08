import { useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "../lib/supabase";
import { Notice } from "../lib/ui";

export default function Login() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
    setBusy(false);
    if (error) setErr(error.message === "Invalid login credentials" ? "Грешен имейл или парола." : error.message);
  }

  async function forgot() {
    setErr(null);
    setInfo(null);
    if (!email.trim()) return setErr("Въведи имейла си и натисни отново „Забравена парола“.");
    setBusy(true);
    const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), { redirectTo: window.location.origin });
    setBusy(false);
    if (error) setErr(`Имейлът не тръгна (${error.message}). Помоли администратора за линк за смяна на паролата.`);
    else setInfo("Ако имейлът е регистриран, ще получиш линк за нова парола.");
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <h1>Fleet Management</h1>
        <p className="muted" style={{ marginTop: -6 }}>Кристера Агро ЕООД</p>
        <label>
          Имейл
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        </label>
        <label>
          Парола
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        </label>
        {err && <Notice kind="err">{err}</Notice>}
        {info && <Notice kind="ok">{info}</Notice>}
        <button className="btn primary" type="submit" disabled={busy}>
          {busy ? "Влизане…" : "Вход"}
        </button>
        <button type="button" className="btn small" style={{ alignSelf: "center", border: 0, background: "none", color: "var(--muted)" }} onClick={forgot} disabled={busy}>
          Забравена парола?
        </button>
      </form>
    </div>
  );
}
