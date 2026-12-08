import { useEffect, useState } from "react";
import InsuranceDues from "./InsuranceDues";
import InsuranceImport from "./InsuranceImport";
import InsurancePolicies from "./InsurancePolicies";

// Застраховки: табове. Следва „Активи“.
type Tab = "dues" | "policies" | "import";

const TABS: { id: Tab; label: string; hash: string }[] = [
  { id: "dues", label: "Падежи по месеци", hash: "#insurance/dues" },
  { id: "policies", label: "Полици", hash: "#insurance/policies" },
  { id: "import", label: "Импорт от Excel", hash: "#insurance/import" },
];

function tabFromHash(): Tab {
  const sub = window.location.hash.split("/")[1];
  return TABS.find((t) => t.id === sub)?.id ?? "dues";
}

export default function Insurance() {
  const [tab, setTab] = useState<Tab>(tabFromHash());

  useEffect(() => {
    const onHash = () => setTab(tabFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  return (
    <div>
      <div className="page-head">
        <h2>Застраховки</h2>
      </div>
      <div className="tabs" role="tablist">
        {TABS.map((t) => (
          <a key={t.id} href={t.hash} role="tab" aria-selected={tab === t.id} className={`tab${tab === t.id ? " active" : ""}`}>
            {t.label}
          </a>
        ))}
      </div>
      {tab === "dues" && <InsuranceDues />}
      {tab === "policies" && <InsurancePolicies />}
      {tab === "import" && <InsuranceImport />}
    </div>
  );
}
