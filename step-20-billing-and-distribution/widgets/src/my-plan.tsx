import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { Panel } from "./library/Panel";
import { Progress } from "./library/Progress";
import { Notice } from "./shared/Notice";
import { useWidget } from "./shared/useWidget";
import "./shared/theme.css";

// Step 20: the company's plan and this month's usage. There is NO checkout here:
// no card field and no payment script. "Upgrade" asks the host to open our own
// billing page in the browser (ui/open-link), where the person signs in and pays
// on Stripe. The limits themselves are checked by the server on every call, so
// nothing on this screen is a control.
interface Plan {
  plan_title: string;
  status: string;
  resets_on: string;
  usage: { meter: string; label: string; used: number; limit: number }[];
  upgrade?: { plan: string; title: string; price: string; includes: string; url: string }[];
  manage_url?: string;
}

const isPlan = (v: unknown): v is Plan => typeof v === "object" && v !== null && typeof (v as Plan).plan_title === "string" && Array.isArray((v as Plan).usage);

function MyPlan() {
  const { app, state, connectionError, call } = useWidget("stockroom-my-plan", isPlan);
  const [fresh, setFresh] = useState<Plan | null>(null);
  const [note, setNote] = useState("");
  if (connectionError) return <Notice text={connectionError} isError />;
  if (state.kind === "waiting") return <Notice text="Loading your plan…" />;
  if (state.kind === "message") return <Notice text={state.text} isError={state.isError} />;

  const p = fresh ?? state.data;

  // Some hosts refuse to open links: then the address is shown to copy.
  const open = async (url: string) => {
    setNote("");
    const result = await app?.openLink({ url }).catch(() => ({ isError: true }));
    if (!result || result.isError) setNote(`Open this address in your browser: ${url}`);
  };
  const refresh = async () => {
    setNote("Checking…");
    try {
      const result = await call("get_my_plan", {});
      if (isPlan(result.structuredContent)) {
        setFresh(result.structuredContent);
        setNote("Up to date.");
      } else setNote("The plan could not be read. Try again in a moment.");
    } catch {
      setNote("The plan could not be read. Try again in a moment.");
    }
  };

  return (
    <main>
      <h1>{p.plan_title} plan</h1>
      <p className="sub">
        This month's usage. Counts start again on {p.resets_on}.{p.status !== "none" && ` Subscription: ${p.status}.`}
      </p>
      {p.usage.map((u) => {
        const reached = u.limit > 0 && u.used >= u.limit;
        const note = u.limit === 0 ? "Not included in this plan" : `${u.used} of ${u.limit}${reached ? " (limit reached)" : ""}`;
        return (
          <Panel key={u.meter} title={u.label.charAt(0).toUpperCase() + u.label.slice(1)} note={note}>
            {u.limit > 0 && <Progress value={Math.min(100, Math.round((u.used / u.limit) * 100))} stopped={reached} label={`${u.label}: ${note}`} />}
          </Panel>
        );
      })}
      {p.upgrade?.map((o) => (
        <Panel key={o.plan} title={`${o.title}: ${o.price}`} note={`${o.includes} a month. You pay on Stripe's page, outside this chat.`}>
          <button type="button" onClick={() => void open(o.url)}>
            Upgrade to {o.title}
          </button>
        </Panel>
      ))}
      <p>
        {p.manage_url && (
          <button type="button" onClick={() => void open(p.manage_url!)}>
            Manage subscription
          </button>
        )}{" "}
        <button type="button" onClick={() => void refresh()}>
          Refresh
        </button>
      </p>
      <p className="sub" role="status">
        {note}
      </p>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <MyPlan />
  </StrictMode>,
);
