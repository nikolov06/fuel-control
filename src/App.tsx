import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase, configError, authLinkType } from "./lib/supabase";
import { Notice } from "./lib/ui";
import Login from "./pages/Login";
import Vehicles from "./pages/Vehicles";
import RefuelImport from "./pages/RefuelImport";
import Refuels from "./pages/Refuels";
import Unmatched from "./pages/Unmatched";
import MonthlyReport from "./pages/MonthlyReport";
import Netfleet from "./pages/Netfleet";
import TripLog from "./pages/TripLog";
import Insurance from "./pages/Insurance";
import Assets from "./pages/Assets";
import Users from "./pages/Users";
import SetPassword from "./pages/SetPassword";
import "./App.css";

// Странично меню по секции. Всяка точка е адрес (#страница или #страница/подстраница).
interface Item { route: string; label: string }
interface Section { id: string; label: string; icon: string; items: Item[] }

const SECTIONS: Section[] = [
  {
    id: "fuel", label: "Гориво", icon: "⛽", items: [
      { route: "report", label: "Месечна справка" },
      { route: "import", label: "Импорт на зареждания" },
      { route: "refuels", label: "Списък зареждания" },
      { route: "unmatched", label: "Неразпознати" },
      { route: "trips", label: "Пътни листове" },
      { route: "netfleet", label: "Нетера (GPS)" },
    ],
  },
  {
    id: "insurance", label: "Застраховки", icon: "🛡️", items: [
      { route: "insurance/dues", label: "Падежи по месеци" },
      { route: "insurance/policies", label: "Полици" },
      { route: "insurance/import", label: "Импорт от Excel" },
    ],
  },
  {
    id: "nomenclatures", label: "Номенклатури", icon: "📚", items: [
      { route: "vehicles", label: "Машини" },
      { route: "assets", label: "Активи" },
    ],
  },
];

const PAGES: Record<string, ReactNode> = {
  report: <MonthlyReport />,
  import: <RefuelImport />,
  refuels: <Refuels />,
  unmatched: <Unmatched />,
  trips: <TripLog />,
  netfleet: <Netfleet />,
  insurance: <Insurance />,
  vehicles: <Vehicles />,
  assets: <Assets />,
};

// Час за автоматично излизане (местно време)
const LOGOUT_HOUR = 23;

// Стари адреси -> новия екран за импорт със съответния таб
const LEGACY: Record<string, string> = { lukoil: "import", manual: "import/manual", insurance: "insurance/dues" };

function currentRoute(): string {
  let h = window.location.hash.replace("#", "");
  if (LEGACY[h]) {
    h = LEGACY[h];
    history.replaceState(null, "", `#${h}`);
  }
  return PAGES[h.split("/")[0]] || h === "users" ? h : "report";
}

/** Кой пункт от менюто е избран: точно съвпадение, иначе по първата част на адреса */
function findItem(route: string, sections: Section[]): { section: Section; item: Item } {
  for (const s of sections) for (const i of s.items) if (i.route === route) return { section: s, item: i };
  const page = route.split("/")[0];
  for (const s of sections) for (const i of s.items) if (i.route.split("/")[0] === page) return { section: s, item: i };
  return { section: sections[0], item: sections[0].items[0] };
}

// Състоянието на менюто се помни в браузъра (ако localStorage не е достъпен, просто не се помни)
function loadPref<T>(key: string, def: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? def : (JSON.parse(v) as T);
  } catch {
    return def;
  }
}
function savePref(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* няма значение */
  }
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [route, setRoute] = useState(currentRoute());
  const [collapsed, setCollapsed] = useState<boolean>(() => loadPref("menu.collapsed", false));
  const [closed, setClosed] = useState<Record<string, boolean>>(() => loadPref("menu.closed", {}));
  const [isAdmin, setIsAdmin] = useState(false);
  const [needPassword, setNeedPassword] = useState<"invite" | "recovery" | null>(authLinkType);

  useEffect(() => {
    document.title = "Fleet Management";
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session);
      setReady(true);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, s) => {
      setSession(s);
      if (event === "PASSWORD_RECOVERY") setNeedPassword("recovery");
    });
    const onHash = () => setRoute(currentRoute());
    window.addEventListener("hashchange", onHash);
    return () => {
      sub.subscription.unsubscribe();
      window.removeEventListener("hashchange", onHash);
    };
  }, []);

  // Роля на влезлия потребител (менюто „Потребители“ е само за админ)
  useEffect(() => {
    if (!session) return setIsAdmin(false);
    supabase.from("app_users").select("role, active").eq("user_id", session.user.id).maybeSingle()
      .then(({ data }) => setIsAdmin(!!data && data.role === "admin" && data.active));
  }, [session]);

  // Автоматично излизане всяка вечер в 23:00: сесия, започнала преди последните 23:00, се прекратява.
  useEffect(() => {
    if (!session) return;
    const check = () => {
      const now = new Date();
      const cutoff = new Date(now);
      cutoff.setHours(LOGOUT_HOUR, 0, 0, 0);
      if (now < cutoff) cutoff.setDate(cutoff.getDate() - 1);
      const signedIn = session.user.last_sign_in_at ? new Date(session.user.last_sign_in_at) : null;
      if (signedIn && signedIn < cutoff) supabase.auth.signOut();
    };
    check();
    const t = window.setInterval(check, 60_000);
    return () => window.clearInterval(t);
  }, [session]);

  useEffect(() => savePref("menu.collapsed", collapsed), [collapsed]);
  useEffect(() => savePref("menu.closed", closed), [closed]);

  if (configError)
    return (
      <div className="login-wrap">
        <Notice kind="err">{configError}</Notice>
      </div>
    );
  if (!ready) return null;
  if (!session) return <Login />;
  if (needPassword)
    return <SetPassword email={session.user.email ?? ""} invite={needPassword === "invite"} onDone={() => setNeedPassword(null)} />;

  const sections = isAdmin
    ? SECTIONS.map((s) => (s.id === "nomenclatures" ? { ...s, items: [...s.items, { route: "users", label: "Потребители" }] } : s))
    : SECTIONS;

  const page = route.split("/")[0] === "users" && !isAdmin ? "report" : route.split("/")[0];
  const { section: activeSection, item: activeItem } = findItem(page === "users" ? "users" : route, sections);

  return (
    <div className={`layout${collapsed ? " menu-collapsed" : ""}`}>
      <aside className="sidebar">
        <div className="brand">
          {!collapsed && <span>Fleet Management</span>}
          <button className="menu-toggle" onClick={() => setCollapsed((c) => !c)} title={collapsed ? "Разгъни менюто" : "Сгъни менюто"}>
            {collapsed ? "»" : "«"}
          </button>
        </div>

        <nav>
          {sections.map((s) => {
            const isActive = s.id === activeSection.id;
            if (collapsed)
              return (
                <a key={s.id} href={`#${s.items[0].route}`} className={`rail-item${isActive ? " active" : ""}`} title={s.label}>
                  <span className="ico">{s.icon}</span>
                </a>
              );
            const open = !closed[s.id] || isActive;
            return (
              <div key={s.id} className="menu-section">
                <button className={`section-head${isActive ? " current" : ""}`} onClick={() => setClosed((c) => ({ ...c, [s.id]: open }))}>
                  <span className="ico">{s.icon}</span>
                  {s.label}
                  <span className="chev">{open ? "▾" : "▸"}</span>
                </button>
                {open && (
                  <div className="section-items">
                    {s.items.map((i) => (
                      <a key={i.route} href={`#${i.route}`} className={i.route === activeItem.route ? "active" : ""}>
                        {i.label}
                      </a>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </nav>

        <div className="user">
          {!collapsed && <div className="company">Кристера Агро ЕООД</div>}
          {!collapsed && <div className="small muted">{session.user.email}</div>}
          <button className="btn small" onClick={() => supabase.auth.signOut()} title="Изход">
            {collapsed ? "⏻" : "Изход"}
          </button>
        </div>
      </aside>
      <main className="content" key={page}>
        <div className="crumb">{activeSection.label} › {activeItem.label}</div>
        {page === "users" ? <Users myId={session.user.id} /> : PAGES[page]}
      </main>
    </div>
  );
}
