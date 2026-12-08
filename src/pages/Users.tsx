import { useEffect, useState } from "react";
import { supabase } from "../lib/supabase";
import { Notice, errText } from "../lib/ui";

// Потребители (само за админ): покана, роля, спиране на достъпа, нов линк за вход.
// Създаването на потребител става през Edge Function admin-users (иска service ключ, който не е в браузъра).

interface User {
  user_id: string;
  email: string;
  full_name: string | null;
  role: "admin" | "user";
  active: boolean;
  created_at: string;
  last_sign_in_at: string | null;
  confirmed: boolean;
}

const fmtTs = (s: string | null) => {
  if (!s) return "";
  const d = new Date(s);
  return `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

async function callAdmin(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { data, error } = await supabase.functions.invoke("admin-users", { body: { ...body, redirect_to: window.location.origin } });
  if (error) {
    // текстът на грешката от функцията е в тялото на отговора
    const ctx = (error as { context?: Response }).context;
    if (ctx && typeof ctx.json === "function") {
      try {
        const j = await ctx.json();
        if (j?.error) throw new Error(j.error);
      } catch (e) {
        if (e instanceof Error && e.message) throw e;
      }
    }
    throw error;
  }
  return (data ?? {}) as Record<string, unknown>;
}

export default function Users({ myId }: { myId: string }) {
  const [users, setUsers] = useState<User[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [link, setLink] = useState<{ email: string; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [inv, setInv] = useState({ email: "", full_name: "", role: "user" as "user" | "admin" });
  const [editing, setEditing] = useState<Record<string, { full_name: string; role: "user" | "admin" }>>({});

  useEffect(() => {
    supabase.rpc("admin_list_users").then(({ data, error }) => {
      if (error) setErr(errText(error));
      else setUsers((data ?? []) as User[]);
    });
  }, [reload]);

  async function run(label: string, fn: () => Promise<void>) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      setErr(`${label}: ${errText(e)}`);
    } finally {
      setBusy(false);
      setReload((n) => n + 1);
    }
  }

  const invite = () => run("Покана", async () => {
    const r = await callAdmin({ action: "invite", ...inv });
    setInv({ email: "", full_name: "", role: "user" });
    if (r.emailed) {
      setLink(null);
      setMsg(`Поканата е изпратена на ${inv.email}.`);
    } else {
      setLink({ email: inv.email, url: String(r.link) });
      setMsg(`Потребителят е създаден, но имейлът не тръгна (${r.email_error}). Изпрати му линка по-долу ръчно.`);
    }
  });

  const newLink = (u: User) => run("Линк", async () => {
    const r = await callAdmin({ action: "link", user_id: u.user_id });
    setLink({ email: u.email, url: String(r.link) });
    setMsg(r.type === "invite" ? "Нов линк за покана. Предишният вече не важи." : "Линк за смяна на паролата. Важи еднократно.");
  });

  const setActive = (u: User, active: boolean) => {
    if (!active && !confirm(`Да спра ли достъпа на ${u.email}? Няма да може да влиза, докато не го пуснеш отново.`)) return;
    run("Достъп", async () => {
      await callAdmin({ action: "set_active", user_id: u.user_id, active });
      setMsg(active ? `${u.email} отново има достъп.` : `Достъпът на ${u.email} е спрян.`);
    });
  };

  const save = (u: User) => run("Запис", async () => {
    const e = editing[u.user_id];
    await callAdmin({ action: "update", user_id: u.user_id, full_name: e.full_name, role: e.role });
    setEditing(({ [u.user_id]: _, ...rest }) => rest);
    setMsg(`${u.email} е записан.`);
  });

  return (
    <div>
      <div className="page-head"><h2>Потребители</h2></div>
      <p className="muted small">
        Вижда се само от администратор. „Админ“ управлява потребителите; „потребител“ работи с всички модули.
        Новият потребител получава покана по имейл и сам си задава парола.
      </p>

      <h3>Покани нов потребител</h3>
      <div className="toolbar">
        <label>Имейл
          <input type="email" value={inv.email} onChange={(e) => setInv({ ...inv, email: e.target.value })} placeholder="ime@agriabg.com" style={{ minWidth: 240 }} />
        </label>
        <label>Име
          <input value={inv.full_name} onChange={(e) => setInv({ ...inv, full_name: e.target.value })} placeholder="Иван Петров" />
        </label>
        <label>Роля
          <select value={inv.role} onChange={(e) => setInv({ ...inv, role: e.target.value as "user" | "admin" })}>
            <option value="user">потребител</option>
            <option value="admin">админ</option>
          </select>
        </label>
        <button className="btn primary" disabled={busy || !inv.email.trim()} onClick={invite}>Изпрати покана</button>
      </div>

      {err && <Notice kind="err">{err}</Notice>}
      {msg && <Notice kind={link ? "warn" : "ok"}>{msg}</Notice>}
      {link && (
        <div className="toolbar">
          <label style={{ flex: 1 }}>Линк за {link.email}
            <input readOnly value={link.url} onFocus={(e) => e.target.select()} />
          </label>
          <button className="btn" onClick={() => navigator.clipboard?.writeText(link.url).then(() => setMsg("Линкът е копиран."))}>Копирай</button>
        </div>
      )}

      <h3>Потребители ({users.length})</h3>
      <div className="table-wrap">
        <table className="grid compact editable">
          <thead>
            <tr><th>Имейл</th><th>Име</th><th>Роля</th><th>Състояние</th><th>Последен вход</th><th>Създаден</th><th></th></tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const ed = editing[u.user_id];
              const me = u.user_id === myId;
              return (
                <tr key={u.user_id} className={u.active ? "" : "dim"}>
                  <td>{u.email}{me && <span className="tag">ти</span>}</td>
                  <td>
                    {ed ? <input value={ed.full_name} onChange={(e) => setEditing({ ...editing, [u.user_id]: { ...ed, full_name: e.target.value } })} />
                      : u.full_name}
                  </td>
                  <td>
                    {ed ? (
                      <select value={ed.role} disabled={me} onChange={(e) => setEditing({ ...editing, [u.user_id]: { ...ed, role: e.target.value as "user" | "admin" } })}>
                        <option value="user">потребител</option>
                        <option value="admin">админ</option>
                      </select>
                    ) : u.role === "admin" ? <b>админ</b> : "потребител"}
                  </td>
                  <td>
                    {!u.active ? <span className="pay pay-cancelled">спрян</span>
                      : !u.confirmed ? <span className="pay pay-due_soon">поканен</span>
                      : <span className="pay pay-paid">активен</span>}
                  </td>
                  <td>{fmtTs(u.last_sign_in_at)}</td>
                  <td>{fmtTs(u.created_at)}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    {ed ? (
                      <>
                        <button className="btn small primary" disabled={busy} onClick={() => save(u)}>Запиши</button>{" "}
                        <button className="btn small" onClick={() => setEditing(({ [u.user_id]: _, ...rest }) => rest)}>Отказ</button>
                      </>
                    ) : (
                      <>
                        <button className="btn small" onClick={() => setEditing({ ...editing, [u.user_id]: { full_name: u.full_name ?? "", role: u.role } })}>Редактирай</button>{" "}
                        {u.active && <button className="btn small" disabled={busy} onClick={() => newLink(u)}>{u.confirmed ? "Линк за парола" : "Нов линк за покана"}</button>}{" "}
                        {!me && (u.active
                          ? <button className="btn small danger" disabled={busy} onClick={() => setActive(u, false)}>Спри достъпа</button>
                          : <button className="btn small" disabled={busy} onClick={() => setActive(u, true)}>Пусни отново</button>)}
                      </>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
