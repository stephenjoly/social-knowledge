import { useEffect, useRef, useState, type FormEvent } from "react";
import { ShieldCheck, Upload } from "lucide-react";
import { ActionButton, CardRow, Input, StatusPill } from "./components/ui/primitives";
import { Feedback, SettingsPageHeader, SettingsSection } from "./settings-ui";
import { useUnsavedChanges } from "./unsaved-changes";
import { api } from "./shared/api";
import type { DownloadNetworkService } from "../src/download-network";
import "./download-network-settings.css";

export type DownloadNetworkState = Awaited<ReturnType<DownloadNetworkService["state"]>> & {
  /** Present only in the disposable review harness, never the normal runtime. */
  syntheticReview?: boolean;
};
type Preview = NonNullable<DownloadNetworkState["profile"]>;
const endpoint = "/api/v1/admin/download-network";
const errorCopy: Record<string, string> = {
  invalid_wireguard_profile: "Check the profile. Use one peer, full-tunnel routes, IP addresses, DNS, and valid WireGuard keys. Scripts and custom routing are not supported.",
  wireguard_profile_required: "Upload a WireGuard profile or enter the connection details.",
  vpn_unavailable: "The VPN could not connect. Check the endpoint, keys, and container setup, then test again. Enabled protection keeps downloads paused.",
  vpn_credentials_unavailable: "The saved profile could not be unlocked. Restore the installation’s credential encryption key or replace the profile.",
  download_network_busy: "A connection change is already running. Wait for it to finish.",
  vpn_setup_required: "This installation needs VPN-enabled startup before it can connect.",
  docker_dns_required: "Start the container on the Docker network supplied by the VPN Compose configuration.",
  disable_vpn_first: "Disable protection before removing the saved profile.",
};
const emptyFields = {
  privateKey: "", publicKey: "", presharedKey: "", endpoint: "",
  addresses: "", dns: "", allowedIps: "0.0.0.0/0, ::/0", persistentKeepalive: "25", mtu: "",
};

export function DownloadNetworkSummary({ state }: { state: DownloadNetworkState }) {
  const title = state.state === "connecting" ? "Connecting"
    : state.ready ? "Downloads protected" : state.enabled ? "Downloads paused" : "VPN disabled";
  return (
    <>
      <CardRow title={title} description={state.enabled
        ? state.ready ? "All instance downloads use WireGuard." : "Downloads wait for the VPN. No direct fallback."
        : "Downloads use this server’s normal connection."}>
        <StatusPill tone={state.ready ? "ok" : state.enabled ? "warn" : "off"}>{state.state === "connecting" ? "Connecting" : state.ready ? "Connected" : state.enabled ? "Waiting" : "Off"}</StatusPill>
      </CardRow>
      {state.exitIp && <CardRow title="Download exit IP" description={state.exitIp} />}
      {state.profile && <CardRow title="Saved endpoint" description={state.profile.endpoint} />}
      {state.lastTestAt && <CardRow title="Last successful check" description={
        new Date(state.lastTestAt).toLocaleString() + (state.lastTestIp ? " · " + state.lastTestIp : "")
      } />}
    </>
  );
}

export function DownloadNetworkSettings({ onUnsavedChange }: {
  onUnsavedChange: (summary: string | null) => void;
}) {
  const [state, setState] = useState<DownloadNetworkState | null>(null);
  const [mode, setMode] = useState<"upload" | "manual">("upload");
  const [profileText, setProfileText] = useState("");
  const [filename, setFilename] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [fields, setFields] = useState(emptyFields);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const fileGeneration = useRef(0);
  const dirty = Boolean(profileText || Object.keys(fields).some(key =>
    fields[key as keyof typeof fields] !== emptyFields[key as keyof typeof fields]));
  useUnsavedChanges(dirty ? "Download networking has an unsaved profile." : null, onUnsavedChange);

  useEffect(() => {
    const abort = new AbortController();
    controller.current = abort;
    const load = async () => {
      try {
        const next = await api<DownloadNetworkState>(endpoint, { signal: abort.signal });
        if (!abort.signal.aborted) setState(next);
      } catch {
        if (!abort.signal.aborted) setError("Could not load download networking. Try reopening Settings.");
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => { abort.abort(); window.clearInterval(timer); fileGeneration.current++; };
  }, []);

  const clearDraft = () => {
    fileGeneration.current++;
    dragDepth.current = 0; setDragging(false);
    setProfileText(""); setFilename(""); setPreview(null); setFields(emptyFields);
    if (fileInput.current) fileInput.current.value = "";
  };
  const input = () => mode === "upload" ? profileText ? { profileText } : undefined : {
    profile: {
      privateKey: fields.privateKey.trim(), publicKey: fields.publicKey.trim(),
      endpoint: fields.endpoint.trim(),
      addresses: fields.addresses.split(",").map(value => value.trim()),
      dns: fields.dns.split(",").map(value => value.trim()),
      allowedIps: fields.allowedIps.split(",").map(value => value.trim()),
      ...(fields.presharedKey.trim() ? { presharedKey: fields.presharedKey.trim() } : {}),
      ...(fields.persistentKeepalive ? { persistentKeepalive: Number(fields.persistentKeepalive) } : {}),
      ...(fields.mtu ? { mtu: Number(fields.mtu) } : {}),
    },
  };
  async function action(kind: "test" | "enable" | "disable" | "remove", event?: FormEvent) {
    event?.preventDefault();
    setBusy(kind); setError(""); setMessage("");
    const signal = controller.current?.signal;
    try {
      const body = kind === "disable" ? { confirmDirectDownloads: true } : kind === "remove" ? undefined : input();
      const result = await api<DownloadNetworkState | { exitIp: string; profile: Preview }>(
        endpoint + (kind === "test" ? "/test" : kind === "disable" ? "/disable" : ""),
        { method: kind === "enable" ? "PUT" : kind === "remove" ? "DELETE" : "POST",
          ...(body ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) },
      );
      if (signal?.aborted) return;
      if (kind === "test" && "profile" in result) {
        setPreview(result.profile);
        setMessage("Connection test passed. Download exit IP: " + result.exitIp + ". Saved settings are unchanged.");
      } else {
        setState(result as DownloadNetworkState);
        clearDraft();
        setMode("upload");
        setConfirmDisable(false);
        window.requestAnimationFrame(() =>
          fileInput.current?.closest(".sm-pane-body")?.scrollTo({ top: 0 }),
        );
        setMessage(kind === "disable" ? "VPN disabled. Downloads now use the normal connection."
          : kind === "remove" ? "Saved profile removed." : "VPN enabled for all instance downloads.");
      }
    } catch (failure) {
      if (signal?.aborted) return;
      setError(errorCopy[failure instanceof Error ? failure.message : ""] ?? "The connection change failed. Check the settings and try again.");
      try {
        const next = await api<DownloadNetworkState>(endpoint, signal ? { signal } : {});
        if (!signal?.aborted) setState(next);
      } catch { /* Keep the last known state; never infer a successful change. */ }
    } finally { if (!signal?.aborted) setBusy(""); }
  }
  async function upload(file: File | undefined) {
    if (!file) return;
    const generation = ++fileGeneration.current;
    setBusy("upload"); setError(""); setMessage(""); setPreview(null); setProfileText(""); setFilename("");
    try {
      if (file.size > 65536) throw new Error("invalid_wireguard_profile");
      const text = await file.text();
      const result = await api<Preview>(endpoint + "/parse", {
        method: "POST", body: JSON.stringify({ profileText: text }),
        ...(controller.current ? { signal: controller.current.signal } : {}),
      });
      if (generation !== fileGeneration.current) return;
      setProfileText(text); setFilename(file.name); setPreview(result);
    } catch {
      if (generation === fileGeneration.current && !controller.current?.signal.aborted)
        setError(errorCopy.invalid_wireguard_profile!);
    } finally {
      if (generation === fileGeneration.current && !controller.current?.signal.aborted) setBusy("");
    }
  }
  const field = (name: keyof typeof fields, label: string, secret = false, required = true) => (
    <div className="st-field" key={name}>
      <label htmlFor={"vpn-" + name}>{label}</label>
      <Input id={"vpn-" + name} value={fields[name]} type={secret ? "password" : "text"}
        autoComplete="off" spellCheck={false} required={required} disabled={Boolean(busy)}
        onChange={event => { setFields(current => ({ ...current, [name]: event.target.value })); setPreview(null); setMessage(""); }} />
    </div>
  );
  const manualComplete = fields.privateKey.trim() && fields.publicKey.trim() &&
    fields.endpoint.trim() && fields.addresses.trim() && fields.dns.trim();
  const canSubmit = Boolean(state?.available && !busy &&
    (mode === "manual" ? manualComplete : profileText || state.profile));
  return (
    <>
      {state?.syntheticReview && <Feedback>Synthetic review: no real VPN tunnel or downloads are running.</Feedback>}
      <SettingsPageHeader description="Optionally protect downloads for everyone on this instance. Only administrators can change this connection." />
      <Feedback error>{error}</Feedback>
      <Feedback>{message}</Feedback>
      {!state && !error && <p role="status">Loading download networking…</p>}
      {state && <>
        <SettingsSection title="Download connection" description="Browsing, AI, and notifications keep using the normal connection.">
          <DownloadNetworkSummary state={state} />
        </SettingsSection>
        {!state.available && <p className="st-description vpn-setup" role="status">
          VPN setup is required on the server. Start this instance with the optional VPN Compose configuration on a Linux Docker host with WireGuard support.
          {" "}<a href="/docs/self-hosting/#download-vpn" target="_blank" rel="noreferrer">View setup instructions</a>.
          {state.enabled && " Protection remains enabled; downloads stay paused."}
        </p>}
        {state.errorCode && errorCopy[state.errorCode] && <Feedback error>{errorCopy[state.errorCode]}</Feedback>}
        <SettingsSection title={state.profile ? "Replace or test profile" : "WireGuard profile"}
          description="Upload a provider’s .conf file or enter its connection details. Saved private keys are encrypted and never shown again.">
          <form className="vpn-form" onSubmit={event => void action("enable", event)}>
            <fieldset disabled={Boolean(busy)} className="vpn-method">
              <legend className="sr-only">Configuration method</legend>
              <label><input type="radio" name="vpn-method" checked={mode === "upload"} onChange={() => { if (dirty && !window.confirm("Discard the unsaved profile?")) return; clearDraft(); setMode("upload"); }} /> Upload profile</label>
              <label><input type="radio" name="vpn-method" checked={mode === "manual"} onChange={() => { if (dirty && !window.confirm("Discard the unsaved profile?")) return; clearDraft(); setMode("manual"); }} /> Enter manually</label>
            </fieldset>
            {mode === "upload" ? <div className={"st-field vpn-upload" + (dragging && !busy ? " is-dragging" : "")}
              role="group" aria-label="WireGuard profile upload area" aria-disabled={Boolean(busy)}
              onDragEnter={event => {
                event.preventDefault();
                if (busy || !event.dataTransfer.types.includes("Files")) return;
                dragDepth.current++; setDragging(true);
              }}
              onDragOver={event => {
                event.preventDefault();
                event.dataTransfer.dropEffect = !busy && event.dataTransfer.types.includes("Files") ? "copy" : "none";
              }}
              onDragLeave={event => {
                event.preventDefault();
                dragDepth.current = Math.max(0, dragDepth.current - 1);
                if (!dragDepth.current) setDragging(false);
              }}
              onDrop={event => {
                event.preventDefault(); event.stopPropagation();
                dragDepth.current = 0; setDragging(false);
                if (busy || !event.dataTransfer.files.length) return;
                if (event.dataTransfer.files.length !== 1) {
                  setError("Drop one WireGuard profile at a time."); setMessage(""); return;
                }
                if (fileInput.current) fileInput.current.files = event.dataTransfer.files;
                void upload(event.dataTransfer.files[0]);
              }}>
              <label htmlFor="vpn-profile-file">WireGuard configuration file</label>
              <p id="vpn-upload-hint" className="st-description" aria-live="polite">
                {dragging && !busy ? "Drop the profile to review it." : "Drop a .conf file here, or choose a file."}
              </p>
              <input ref={fileInput} id="vpn-profile-file" type="file" accept=".conf,text/plain"
                aria-describedby="vpn-upload-hint"
                disabled={Boolean(busy)} onChange={event => void upload(event.target.files?.[0])} />
              {filename && <p className="st-description">{filename}</p>}
              {!profileText && state.profile && <p className="st-description">Without a new file, tests use the saved profile.</p>}
            </div> : <div className="vpn-fields">
              {field("privateKey", "Private key", true)}
              {field("publicKey", "Peer public key")}
              {field("endpoint", "Endpoint (host:port)")}
              {field("addresses", "Interface addresses (comma-separated CIDRs)")}
              {field("dns", "VPN DNS servers (comma-separated IPs)")}
              <details className="vpn-advanced"><summary>Advanced settings</summary><div className="vpn-fields">
                {field("presharedKey", "Preshared key (optional)", true, false)}
                {field("allowedIps", "Allowed IPs (full-tunnel routes)")}
                {field("persistentKeepalive", "Persistent keepalive (seconds)", false, false)}
                {field("mtu", "MTU (optional)", false, false)}
              </div></details>
            </div>}
            {preview && <dl className="vpn-review" aria-label="Profile review">
              <div><dt>Endpoint</dt><dd>{preview.endpoint}</dd></div>
              <div><dt>Interface</dt><dd>{preview.addresses.join(", ")}</dd></div>
              <div><dt>VPN DNS</dt><dd>{preview.dns.join(", ")}</dd></div>
              <div><dt>Routes</dt><dd>{preview.allowedIps.join(", ")}</dd></div>
              <div><dt>Private key</dt><dd>Present · hidden</dd></div>
            </dl>}
            <div className="st-inline-controls">
              <ActionButton icon={ShieldCheck} variant="primary" type="submit" disabled={!canSubmit}>{busy === "enable" ? "Connecting…" : "Test & enable"}</ActionButton>
              <ActionButton icon={Upload} disabled={!canSubmit} onClick={() => void action("test")}>{busy === "test" ? "Testing…" : "Test connection"}</ActionButton>
              {dirty && <ActionButton disabled={Boolean(busy)} onClick={clearDraft}>Discard changes</ActionButton>}
            </div>
          </form>
        </SettingsSection>
        {state.enabled && <SettingsSection title="Disable protection" description="Disabling the VPN sends future downloads through this server’s normal connection.">
          <div className="vpn-form">
            <label className="st-check"><input type="checkbox" checked={confirmDisable} disabled={Boolean(busy)} onChange={event => setConfirmDisable(event.target.checked)} /> I understand downloads will use the normal connection.</label>
            <ActionButton variant="danger" disabled={!confirmDisable || Boolean(busy)} onClick={() => void action("disable")}>{busy === "disable" ? "Disabling…" : "Disable VPN"}</ActionButton>
          </div>
        </SettingsSection>}
        {!state.enabled && state.profile && <ActionButton disabled={Boolean(busy)} onClick={() => void action("remove")}>Remove saved profile</ActionButton>}
      </>}
    </>
  );
}
