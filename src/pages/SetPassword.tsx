import { useState } from "react";
import type { FormEvent } from "react";
import { supabase } from "../lib/supabase";
import { Notice } from "../lib/ui";

// След линк от покана или „Забравена парола“: потребителят си задава парола.
export default function SetPassword({ email, invite, onDone }: { email: string; invite: boolean; onDone: () => void }) {
  const [p1, setP1] = useState("");
  const [p2, setP2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (p1.length < 8) return setErr("Паролата трябва да е поне 8 знака.");
    if (p1 !== p2) return setErr("Двете пароли не съвпадат.");
    setBusy(true);
    const { error } = await supabase.auth.updateUser({ password: p1 });
    setBusy(false);
    if (error) return setErr(error.message);
    onDone();
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <h1>Fleet Management</h1>
        <p className="muted" style={{ marginTop: -6 }}>Кристера Агро ЕООД</p>
        <p>{invite ? "Добре дошъл! Задай парола за входа си." : "Задай нова парола."}</p>
        <p className="small muted">{email}</p>
        <label>
          Нова парола (поне 8 знака)
          <input type="password" value={p1} onChange={(e) => setP1(e.target.value)} autoComplete="new-password" required />
        </label>
        <label>
          Повтори паролата
          <input type="password" value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" required />
        </label>
        {err && <Notice kind="err">{err}</Notice>}
        <button className="btn primary" type="submit" disabled={busy}>
          {busy ? "Записване…" : "Запиши паролата"}
        </button>
      </form>
    </div>
  );
}
