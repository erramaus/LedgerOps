import { useState } from "react";

export type DemoProfile = { id: string; name: string; industry: string };

function readProfiles(key: string): DemoProfile[] {
  const rows: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
  if (!Array.isArray(rows) || !rows.every(row =>
    row && typeof row.id === "string" && row.id.startsWith("profile-") &&
    typeof row.name === "string" && row.name.trim() && typeof row.industry === "string"
  )) throw new Error("Invalid demo profiles");
  return rows;
}

// Only fictional profiles are stored here. Profile IDs never go to the accounting APIs.
export function useDemoProfiles(subject: string, onOpen: () => void) {
  const key = "ledgerops.demo.profiles.v1:" + subject;
  const [initial] = useState<{ profiles: DemoProfile[]; error: string | null }>(() => {
    if (typeof window === "undefined") return { profiles: [], error: null };
    try {
      return { profiles: readProfiles(key), error: null };
    } catch {
      return { profiles: [], error: "Could not load demo profiles. Check browser storage; existing data has not been changed." };
    }
  });
  const [profiles, setProfiles] = useState(initial.profiles);
  const [active, select] = useState<DemoProfile | null>(null);
  function setActive(profile: DemoProfile | null) {
    if (profile) onOpen();
    select(profile);
  }
  function save(profile: DemoProfile) {
    const rows = readProfiles(key);
    const next = [...rows.filter(row => row.id !== profile.id), profile];
    localStorage.setItem(key, JSON.stringify(next));
    setProfiles(next);
    setActive(profile);
  }
  return { profiles, active, setActive, save, error: initial.error, back: () => { onOpen(); select(null); } };
}

export type ProfileDirectory = ReturnType<typeof useDemoProfiles>;

export function DemoProfiles({ directory, reserved }: { directory: ProfileDirectory; reserved: string[] }) {
  const { active, profiles, setActive, save } = directory;
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const normalize = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
  return (
    <section className="panel demo-profiles" aria-label="Demo client profiles">
      <h2>{active?.name ?? "Demo client profiles"}</h2>
      <p className="muted">Use fictional names only. Profiles stay in this browser and have no connected books or bank accounts.</p>
      {directory.error && <p role="alert">{directory.error}</p>}
      {editing ? (
        <form onSubmit={event => {
          event.preventDefault();
          const fields = new FormData(event.currentTarget);
          const name = String(fields.get("name") ?? "").trim().replace(/\s+/g, " ");
          if (!name) return setError("Enter a company name.");
          const names = [...reserved, ...profiles.filter(p => p.id !== active?.id).map(p => p.name)];
          if (names.some(n => normalize(n) === normalize(name))) return setError("That client already exists.");
          try {
            save({ id: active?.id ?? "profile-" + crypto.randomUUID(), name, industry: String(fields.get("industry") ?? "").trim() });
            setEditing(false);
          } catch {
            setError("Could not save this profile. Check browser storage and try again.");
          }
        }}>
          <label>Company name<input name="name" required autoFocus maxLength={80} defaultValue={active?.name} /></label>
          <label>Industry (optional)<input name="industry" maxLength={80} defaultValue={active?.industry} /></label>
          {error && <p role="alert">{error}</p>}
          <button className="primary-button" type="submit">Save client</button>
          <button className="text-button" type="button" onClick={() => setEditing(false)}>Cancel</button>
        </form>
      ) : (
        <>
          {active && <p>{active.industry || "Industry not specified"} · Profile only</p>}
          <button className="primary-button" disabled={Boolean(directory.error)} onClick={() => { setEditing(true); setError(""); }}>{active ? "Edit profile" : "Add client +"}</button>
          {active ? <button className="text-button" onClick={directory.back}>Back to clients</button> :
            profiles.map(profile => <button key={profile.id} className="client-card" onClick={() => setActive(profile)}>{profile.name} · Profile only →</button>)}
        </>
      )}
    </section>
  );
}
