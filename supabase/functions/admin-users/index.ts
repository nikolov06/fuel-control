// Supabase Edge Function: admin-users
// Управление на потребителите от екрана „Номенклатури → Потребители“. Само за админ.
//
// Тяло на заявката (JSON):
//   { "action": "invite", "email": "...", "full_name": "...", "role": "user" | "admin", "redirect_to": "https://..." }
//       -> създава потребителя и изпраща покана по имейл; ако имейлът не тръгне,
//          връща линк за покана, който админът праща ръчно (Outlook, Teams…)
//   { "action": "link", "user_id": "...", "redirect_to": "https://..." }
//       -> нов линк: покана (ако още не е влизал) или смяна на парола
//   { "action": "set_active", "user_id": "...", "active": true | false }
//       -> спира / пуска входа (Supabase ban)
//   { "action": "update", "user_id": "...", "full_name": "...", "role": "user" | "admin" }
//
// Достъп: Authorization: Bearer <JWT на влязъл потребител с роля admin>.
// SUPABASE_URL, SUPABASE_ANON_KEY и SUPABASE_SERVICE_ROLE_KEY се подават автоматично.

import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  const url = Deno.env.get("SUPABASE_URL")!;
  const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  // 1. Кой вика и админ ли е
  const auth = req.headers.get("Authorization") ?? "";
  const asUser = createClient(url, anon, { global: { headers: { Authorization: auth } } });
  const { data: me, error: meErr } = await asUser.auth.getUser();
  if (meErr || !me.user) return json({ error: "Не си влязъл." }, 401);

  const admin = createClient(url, service, { auth: { persistSession: false } });
  const { data: myRow } = await admin.from("app_users").select("role, active").eq("user_id", me.user.id).maybeSingle();
  if (!myRow || myRow.role !== "admin" || !myRow.active) return json({ error: "Само администратор може да управлява потребителите." }, 403);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "Невалидна заявка." }, 400);
  }
  const action = String(body.action ?? "");
  const redirectTo = typeof body.redirect_to === "string" ? body.redirect_to : undefined;
  const role = body.role === "admin" ? "admin" : "user";

  try {
    if (action === "invite") {
      const email = String(body.email ?? "").trim().toLowerCase();
      const fullName = String(body.full_name ?? "").trim() || null;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Невалиден имейл." }, 400);

      // 1) Покана по имейл (през SMTP на Supabase). 2) Ако имейлът не тръгне, линк за ръчно изпращане.
      // Важно: всеки нов линк обезсилва предишния, затова линк се прави само ако имейлът не е тръгнал.
      let emailed = false;
      let emailError: string | null = null;
      let actionLink: string | null = null;
      let userId: string | null = null;

      const { data: inv, error: invErr } = await admin.auth.admin.inviteUserByEmail(email, { redirectTo, data: { full_name: fullName } });
      if (!invErr) {
        emailed = true;
        userId = inv.user.id;
      } else {
        if (/already been registered|already registered|already exists/i.test(invErr.message)) {
          return json({ error: "Вече има потребител с този имейл." }, 409);
        }
        emailError = invErr.message;
        const { data: link, error: linkErr } = await admin.auth.admin.generateLink({
          type: "invite", email, options: { redirectTo, data: { full_name: fullName } },
        });
        if (linkErr) throw linkErr;
        userId = link.user.id;
        actionLink = link.properties.action_link;
      }

      await admin.from("app_users").upsert({ user_id: userId, email, full_name: fullName, role, active: true });
      return json({ ok: true, user_id: userId, emailed, email_error: emailError, link: actionLink });
    }

    const userId = String(body.user_id ?? "");
    if (!userId) return json({ error: "Липсва потребител." }, 400);

    if (action === "link") {
      const { data: u, error } = await admin.auth.admin.getUserById(userId);
      if (error || !u.user?.email) throw error ?? new Error("Няма такъв потребител.");
      const type = u.user.email_confirmed_at ? "recovery" : "invite";
      const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type, email: u.user.email, options: { redirectTo } });
      if (linkErr) throw linkErr;
      return json({ ok: true, link: link.properties.action_link, type });
    }

    if (action === "set_active") {
      if (userId === me.user.id) return json({ error: "Не можеш да спреш себе си." }, 400);
      const active = body.active === true;
      const { error } = await admin.auth.admin.updateUserById(userId, { ban_duration: active ? "none" : "876000h" });
      if (error) throw error;
      await admin.from("app_users").update({ active }).eq("user_id", userId);
      return json({ ok: true });
    }

    if (action === "update") {
      if (userId === me.user.id && role !== "admin") return json({ error: "Не можеш да махнеш собствената си админ роля." }, 400);
      const fullName = String(body.full_name ?? "").trim() || null;
      await admin.from("app_users").update({ full_name: fullName, role }).eq("user_id", userId);
      return json({ ok: true });
    }

    return json({ error: `Непознато действие: ${action}` }, 400);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
