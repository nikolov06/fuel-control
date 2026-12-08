import { useEffect, useState } from "react";
import InsuranceDues from "./InsuranceDues";
import InsuranceImport from "./InsuranceImport";
import InsurancePolicies from "./InsurancePolicies";

// Застраховки: подстраниците се избират от страничното меню (#insurance/dues, /policies, /import).
type Sub = "dues" | "policies" | "import";

const TITLES: Record<Sub, string> = { dues: "Падежи по месеци", policies: "Полици", import: "Импорт от Excel" };

function subFromHash(): Sub {
  const sub = window.location.hash.split("/")[1] as Sub;
  return sub in TITLES ? sub : "dues";
}

export default function Insurance() {
  const [sub, setSub] = useState<Sub>(subFromHash());

  useEffect(() => {
    const onHash = () => setSub(subFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  return (
    <div>
      <div className="page-head">
        <h2>{TITLES[sub]}</h2>
      </div>
      {sub === "dues" && <InsuranceDues />}
      {sub === "policies" && <InsurancePolicies />}
      {sub === "import" && <InsuranceImport />}
    </div>
  );
}
