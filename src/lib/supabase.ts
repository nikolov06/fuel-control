import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

// Ключът е JWT (три части с точки) или нов публичен ключ sb_publishable_…
const keyLooksValid = !!key && (/^sb_publishable_[\w-]{20,}$/.test(key) || /^[\w-]+\.[\w-]+\.[\w-]+$/.test(key));

export const configError =
  !url || !key || url.includes("ТВОЯ") || key.includes("ПОСТАВИ")
    ? "Липсват ключовете в .env.local (VITE_SUPABASE_URL и VITE_SUPABASE_ANON_KEY). След промяна спри и пусни отново npm run dev."
    : key.startsWith("sb_secret_")
      ? "В VITE_SUPABASE_ANON_KEY е тайният ключ (sb_secret_…). Сложи публичния: anon (JWT) или sb_publishable_…"
      : !keyLooksValid
        ? `VITE_SUPABASE_ANON_KEY в .env.local не прилича на ключ (${key.length} знака). Копирай целия anon ключ от Supabase → Project Settings → API Keys. След промяна спри и пусни отново npm run dev.`
        : null;

// Линк от покана или „Забравена парола“: адресът завършва на #access_token=…&type=invite|recovery.
// Четем типа преди клиентът на Supabase да изчисти адреса.
export const authLinkType: "invite" | "recovery" | null = (() => {
  const m = typeof window !== "undefined" ? window.location.hash.match(/[#&]type=(invite|recovery)\b/) : null;
  return m ? (m[1] as "invite" | "recovery") : null;
})();

export const supabase = createClient(url || "http://localhost", key || "missing");
