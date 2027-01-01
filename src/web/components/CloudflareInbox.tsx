import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, CircleAlert, Clock3, Minus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { InboxSetupSteps } from "../../shared/cloudflare";
import { isDomainName, isLocalPart } from "../../shared/inbox-address";
import { ApiError, fetchCloudflareZones, setupCloudflareInbox } from "../api";
import { CLOUDFLARE_EMAIL_SENDING_URL } from "../cloudflare-dashboard";
import { cloudflareQueryOptions } from "../cloudflare";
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

  const conflict = steps?.rule.status === "conflict";
  const expired = Boolean(error?.reconnectRequired || (zones.error instanceof ApiError && zones.error.reconnectRequired));
  const { onExpired } = props;
  useEffect(() => { onExpired(expired); }, [expired, onExpired]);

  if (expired) {
    return (
      <div className="space-y-3">
        <p role="alert">Your authorization expired. Reconnect to continue.</p>
        <div className="flex flex-wrap gap-2">
          <ConnectButton reconnect />
          <Button type="button" variant="ghost" className="min-h-11" onClick={props.onManual}>Set up manually</Button>
        </div>
      </div>
    );
  }

  return (
    <form className="min-w-0" onSubmit={(event) => {
      event.preventDefault();
      if (!valid || busy || conflict || setup.isSuccess) return;
      setup.mutate({ zone_id: zone?.id, domain, local_part: localPart });
    }}>
      {!setup.isSuccess && (
        <fieldset className="min-w-0 space-y-3" disabled={busy} onChange={() => { if (setup.isError) setup.reset(); }}>
          <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,2fr)_auto_minmax(0,3fr)] sm:gap-2">
            <label className="min-w-0 text-sm font-medium">
              Inbox prefix
              <Input className="mt-1.5 min-h-11" placeholder="support" autoComplete="off" autoCapitalize="none"
                value={prefix} maxLength={64} onChange={(e) => setPrefix(e.target.value)} required />
            </label>
            <span aria-hidden="true" className="hidden self-end pb-3 text-muted-foreground sm:block">@</span>
            <div className="min-w-0">
              <label htmlFor="inbox-zone" className="text-sm font-medium">Domain</label>
              {zones.data?.zones.length ? (
                <Select value={selected} onValueChange={(value) => { setSelected(value); setup.reset(); }} disabled={busy}>
                  <SelectTrigger id="inbox-zone" className="mt-1.5 min-h-11 w-full min-w-0">
                    <SelectValue placeholder="Choose a domain" />
                  </SelectTrigger>
                  <SelectContent position="popper" className="max-w-[calc(100vw-3rem)]">
                    {zones.data.zones.map((item) => (
                      <SelectItem key={item.id} className="min-h-11 [overflow-wrap:anywhere]" value={item.id}>{item.name}</SelectItem>
                    ))}
                    <SelectItem className="min-h-11" value="custom">Custom domain</SelectItem>
                  </SelectContent>
                </Select>
              ) : zones.isPending ? (
                <p role="status" className="mt-1.5 flex min-h-11 items-center text-muted-foreground">Loading domains…</p>
              ) : null}
              {useCustom && (
                <Input id={zones.data?.zones.length ? "custom-domain" : "inbox-zone"} aria-label="Custom domain"
                  className="mt-1.5 min-h-11" placeholder="example.com" autoComplete="off" autoCapitalize="none"
                  value={custom} onChange={(e) => setCustom(e.target.value)} required />
              )}
            </div>
          </div>
          {zone && <p className="text-xs text-muted-foreground">
            Routing {enabled(zone.routing_enabled)} · Sending {enabled(zone.sending_enabled)}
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
            {setup.data?.mailbox.address ?? localPart + "@" + domain}
          </output>
        )}
        {conflict && <p role="alert" className="mt-1 text-destructive">Choose a different prefix or domain.</p>}
        {!steps && <p className="mt-1 text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">
          Adds mail DNS records and routes only this address to {props.worker}. Existing rules stay in place.
        </p>}
      </div>
      {steps ? <SetupResults steps={steps} /> : setup.isError && (
        <p role="alert" className="mb-4 text-destructive">{error?.message ?? "Couldn’t configure this inbox. Try again."}</p>
      )}

      <DialogFooter>
        {setup.data && steps?.sending.status !== "ready" && (
          <Button asChild variant="outline" className="min-h-11">
            <a href={CLOUDFLARE_EMAIL_SENDING_URL} target="_blank" rel="noreferrer">Check Email Sending</a>
          </Button>
        )}
        {setup.data ? (
          <Button type="button" className="min-h-11" onClick={() => props.onDone(setup.data.mailbox.id)}>Done</Button>
        ) : (
          <>
            <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={props.onManual}>
              Set up manually
            </Button>
            <Button type="submit" className="min-h-11 transition-transform active:scale-[0.97] motion-reduce:transition-none" disabled={!valid || busy || conflict}>
              {setup.isPending ? "Configuring inbox…" : "Auto-configure & Add Inbox"}
            </Button>
          </>
        )}
      </DialogFooter>
    </form>
  );
}
