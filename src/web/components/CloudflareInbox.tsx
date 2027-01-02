import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, CircleAlert, Clock3, Minus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { CloudflareZone, InboxSetupSteps } from "../../shared/cloudflare";
import { isDomainName, isLocalPart } from "../../shared/inbox-address";
import { ApiError, fetchCloudflareZones, setupCloudflareInbox } from "../api";
import { CLOUDFLARE_EMAIL_SENDING_URL } from "../cloudflare-dashboard";
import { cloudflareQueryOptions, confirmedReplacement, splitInboxInput } from "../cloudflare";
import { ConnectButton, zonesKey } from "./CloudflareConnection";

export const setupKey = ["cloudflare", "setup-inbox"];

const labels = [
  ["routing", "Email Routing"],
  ["rule", "Exact address rule"],
  ["sending", "Email Sending"],
  ["registration", "Inbox registration"],
] as const;

function stepStyle(status: InboxSetupSteps[keyof InboxSetupSteps]["status"]) {
  switch (status) {
    case "replaced": return { Icon: Check, text: "Replaced", color: "text-emerald-800" };
    case "failed": return { Icon: X, text: "Failed", color: "text-destructive" };
    case "skipped": return { Icon: Minus, text: "Skipped", color: "text-muted-foreground" };
    case "conflict": return { Icon: CircleAlert, text: "Conflict", color: "text-destructive" };
    case "manual_action_required": return { Icon: CircleAlert, text: "Action needed", color: "text-amber-800" };
    case "enabled_pending_dns": return { Icon: Clock3, text: "Pending DNS", color: "text-amber-800" };
    default: return { Icon: Check, text: "Done", color: "text-emerald-800" };
  }
}

function SetupResults({ steps }: { steps: InboxSetupSteps }) {
  return (
    <ol aria-label="Setup results" aria-live="polite" className="divide-y border-t">
      {labels.map(([key, label]) => {
        const { Icon, text, color } = stepStyle(steps[key].status);
        return (
          <li key={key} className="py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 font-medium">
              <h3>{label}</h3>
              <span className={"flex items-center gap-1 text-xs " + color}>
                <Icon className="size-4" aria-hidden="true" />{text}
              </span>
            </div>
            <p className="mt-1 text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">
              {steps[key].detail}
            </p>
          </li>
        );
      })}
    </ol>
  );
}

function enabled(value: boolean | "unknown") {
  return value === "unknown" ? "unknown" : value ? "on" : "off";
}

const optionStyle = "flex min-h-11 w-full items-center gap-2 px-2.5 py-2 text-left hover:bg-muted aria-pressed:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset active:scale-[0.97]";

function DomainOptions({ zones, selected, onSelect }: {
  zones: CloudflareZone[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const matches = zones.filter((zone) => zone.name.toLowerCase().includes(query));

  return (
    <div className="overflow-hidden rounded-lg border border-input">
      {zones.length > 5 && (
        <div className="border-b p-1.5">
          <Input className="min-h-11" aria-label="Filter domains" placeholder="Filter domains…"
            autoCapitalize="none" autoComplete="off" spellCheck={false}
            value={filter} onChange={(event) => setFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (matches.length === 1) onSelect(matches[0].id);
            }} />
        </div>
      )}
      <div className="max-h-56 overflow-y-auto overscroll-contain touch-pan-y">
        {matches.map((zone) => (
          <button key={zone.id} type="button" className={optionStyle}
            aria-pressed={zone.id === selected} onClick={() => onSelect(zone.id)}>
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{zone.name}</span>
            <span className="shrink-0 text-xs text-muted-foreground">Routing {enabled(zone.routing_enabled)}</span>
            {zone.id === selected && <Check className="size-4 shrink-0" aria-hidden="true" />}
          </button>
        ))}
        {!matches.length && <p role="status" className="px-2.5 py-3 text-muted-foreground">No matching domains.</p>}
      </div>
      <button type="button" className={optionStyle + " justify-between border-t"}
        aria-pressed={selected === "custom"} onClick={() => onSelect("custom")}>
        Custom domain
        {selected === "custom" && <Check className="size-4" aria-hidden="true" />}
      </button>
    </div>
  );
}

export function CloudflareInbox(props: {
  worker: string;
  disabled: boolean;
  onExpired: (expired: boolean) => void;
  onManual: () => void;
  onDone: (id: number) => void;
}) {
  const client = useQueryClient();
  const [selected, setSelected] = useState("");
  const [custom, setCustom] = useState("");
  const [prefix, setPrefix] = useState("");
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [addressDraft, setAddressDraft] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const zones = useQuery({
    ...cloudflareQueryOptions,
    queryKey: zonesKey,
    queryFn: fetchCloudflareZones,
  });
  const setup = useMutation({
    mutationKey: setupKey,
    mutationFn: setupCloudflareInbox,
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: ["mailboxes"] }),
        client.invalidateQueries({ queryKey: ["domains"] }),
        client.invalidateQueries({ queryKey: zonesKey, refetchType: "none" }),
      ]);
    },
  });
  const zone = zones.data?.zones.find((item) => item.id === selected);
  const useCustom = selected === "custom" || (!zones.isPending && !zones.data?.zones.length);
  const domain = (useCustom ? custom : zone?.name ?? "").trim().toLowerCase();
  const localPart = prefix.trim().toLowerCase();
  const valid = isDomainName(domain) && isLocalPart(localPart);
  const busy = setup.isPending || props.disabled;
  const error = setup.error instanceof ApiError ? setup.error : null;
  const steps = setup.data?.steps ?? error?.steps;

  const address = localPart + "@" + domain;
  const input = { zone_id: zone?.id, domain, local_part: localPart };
  const conflict = steps?.rule.status === "conflict";
  const replacement = conflict && valid && !busy ? confirmedReplacement(input, setup.variables, confirmReplace) : null;
  const expired = Boolean(error?.reconnectRequired || (zones.error instanceof ApiError && zones.error.reconnectRequired));
  const { onExpired } = props;
  useEffect(() => { onExpired(expired); }, [expired, onExpired]);

  function resetSetup() {
    setConfirmReplace(false);
    if (setup.isError) setup.reset();
  }

  function changePrefix(value: string) {
    resetSetup();
    const split = splitInboxInput(value, zones.data?.zones ?? []);
    if (!split?.selected) {
      setAddressDraft(null);
      setPrefix(value);
      return;
    }
    // A typed domain can continue past an exact match (example.com → example.com.au).
    setAddressDraft((addressDraft ?? prefix).includes("@") ? value : null);
    setPrefix(split.localPart);
    setSelected(split.selected);
    setCustom(split.custom);
    setExpanded(false);
  }

  if (expired) {
    return (
      <div className="space-y-3">
        <p role="alert">Your authorization expired. Reconnect to continue.</p>
        <div className="flex flex-wrap gap-2">
          <ConnectButton reconnect />
          <Button type="button" variant="ghost" className="min-h-11 active:scale-[0.97]" onClick={props.onManual}>Set up manually</Button>
        </div>
      </div>
    );
  }

  return (
    <form className="min-w-0" onSubmit={(event) => {
      event.preventDefault();
      if (!valid || busy || conflict || setup.isSuccess) return;
      setup.mutate(input);
    }}>
      {!setup.isSuccess && (
        <fieldset className="min-w-0 space-y-3" disabled={busy}>
          <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_auto_minmax(0,3fr)] sm:gap-2">
            <label className="min-w-0 text-sm font-medium">
              Inbox prefix
              <Input className="mt-1.5 min-h-11" placeholder="support" autoComplete="off" autoCapitalize="none"
                value={addressDraft ?? prefix} onChange={(event) => changePrefix(event.target.value)}
                onBlur={() => setAddressDraft(null)} required />
            </label>
            <span aria-hidden="true" className="hidden self-start pt-9 text-muted-foreground sm:block">@</span>
            <div className="min-w-0">
              <label id="inbox-zone-label" htmlFor="inbox-zone" className="text-sm font-medium">Domain</label>
              {zones.data?.zones.length ? (
                <button ref={trigger} id="inbox-zone" type="button" aria-expanded={expanded}
                  aria-controls="inbox-zone-options" aria-labelledby="inbox-zone-label inbox-zone"
                  className="mt-1.5 flex min-h-11 w-full items-center gap-2 rounded-lg border border-input px-2.5 py-2 text-left focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.97]"
                  onClick={() => setExpanded(!expanded)}>
                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                    {zone?.name ?? (useCustom ? "Custom domain" : "Choose a domain")}
                  </span>
                  {zone && <span className="shrink-0 text-xs text-muted-foreground">Routing {enabled(zone.routing_enabled)}</span>}
                  <ChevronDown aria-hidden="true" className={"size-4 shrink-0" + (expanded ? " rotate-180" : "")} />
                </button>
              ) : zones.isPending ? (
                <p role="status" className="mt-1.5 flex min-h-11 items-center text-muted-foreground">Loading domains…</p>
              ) : null}
              {useCustom && (
                <Input id={zones.data?.zones.length ? "custom-domain" : "inbox-zone"} aria-label="Custom domain"
                  className="mt-1.5 min-h-11" placeholder="example.com" autoComplete="off" autoCapitalize="none"
                  value={custom} onChange={(event) => {
                    setCustom(event.target.value);
                    resetSetup();
                  }} required />
              )}
            </div>
            <div id="inbox-zone-options" hidden={!expanded} className="sm:col-span-3">
              {expanded && zones.data && (
                <DomainOptions zones={zones.data.zones} selected={selected} onSelect={(id) => {
                  setSelected(id);
                  setExpanded(false);
                  resetSetup();
                  trigger.current?.focus();
                }} />
              )}
            </div>
          </div>
          {zone && <p className="text-xs text-muted-foreground">
            Sending {enabled(zone.sending_enabled)}
          </p>}
          {zones.isError && <p role="alert" className="text-sm text-amber-800">Couldn’t list zones. Enter an active domain manually.</p>}
          {localPart && !isLocalPart(localPart) && (
            <p role="alert" className="text-sm text-destructive">Use letters, numbers, +, -, _ or single dots between characters.</p>
          )}
          {domain && !isDomainName(domain) && (
            <p role="alert" className="text-sm text-destructive">Enter a domain such as example.com, without a URL or path.</p>
          )}
        </fieldset>
      )}

      <div className="my-4 min-w-0">
        {valid && (
          <output className="block text-base font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere]">
            {setup.data?.mailbox.address ?? address}
          </output>
        )}
        {!steps && <p className="mt-1 text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          Adds mail DNS records and routes only this address to {props.worker}. Replacing an existing rule requires confirmation.
        </p>}
      </div>
      {conflict ? (
        <div className="mb-4 text-sm [overflow-wrap:anywhere]">
          <div role="alert" className="flex gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
            <div className="min-w-0">
              <h3 className="font-semibold">Routing rule conflict</h3>
              <p className="mt-1">{steps.rule.detail} Replacing this rule will route mail to {props.worker}.</p>
            </div>
          </div>
          <label className="mt-3 flex min-h-11 cursor-pointer items-start gap-2.5">
            <input type="checkbox" checked={confirmReplace} disabled={busy}
              className="mt-0.5 size-4 shrink-0 accent-destructive"
              onChange={(event) => setConfirmReplace(event.target.checked)} />
            <span>I understand this will replace the existing Cloudflare routing rule for <strong>{address}</strong>.</span>
          </label>
        </div>
      ) : steps ? <SetupResults steps={steps} /> : setup.isError && (
        <p role="alert" className="mb-4 text-destructive">{error?.message ?? "Couldn’t configure this inbox. Try again."}</p>
      )}

      {error?.status === 403 && (
        <p className="mb-4 text-sm">Use Disconnect above, then connect Cloudflare again to grant the new permissions.</p>
      )}

      <DialogFooter>
        {setup.data && steps?.sending.status !== "ready" && (
          <Button asChild variant="outline" className="min-h-11 active:scale-[0.97]">
            <a href={CLOUDFLARE_EMAIL_SENDING_URL} target="_blank" rel="noreferrer">Check Email Sending</a>
          </Button>
        )}
        {setup.data ? (
          <Button type="button" className="min-h-11 active:scale-[0.97]" onClick={() => props.onDone(setup.data.mailbox.id)}>Done</Button>
        ) : (
          <>
            <Button type="button" variant="ghost" className="min-h-11 active:scale-[0.97]" disabled={busy} onClick={props.onManual}>
              Set up manually
            </Button>
            {conflict ? (
              <Button type="button" variant="destructive" disabled={!replacement}
                className="min-h-11 bg-red-700 text-white transition-transform hover:bg-red-800 active:scale-[0.97] disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100 motion-reduce:transition-none dark:bg-red-700 dark:hover:bg-red-800"
                onClick={() => {
                  if (!replacement) return;
                  setConfirmReplace(false);
                  setup.mutate(replacement);
                }}>
                Replace rule &amp; Add Inbox
              </Button>
            ) : (
              <Button type="submit" className="min-h-11 transition-transform active:scale-[0.97] motion-reduce:transition-none" disabled={!valid || busy}>
                {setup.isPending ? "Configuring inbox…" : "Auto-configure & Add Inbox"}
              </Button>
            )}
          </>
        )}
      </DialogFooter>
    </form>
  );
}
