import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Plus, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import type { ApiKeyMetadata } from "../../shared/api-keys";
import { createApiKey, fetchApiEmailLogs, fetchApiKeys, fetchDomains, revokeApiKey } from "../api";
import { resendExamples, toggleDomain } from "../api-keys";
import { SettingsBlock, SettingsPanel } from "./SettingsNavigation";

const formatTime = (value: string) =>
  new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function CopyButton({ value, label }: { value: string; label: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus("copied");
      setTimeout(() => setStatus("idle"), 2000);
    } catch {
      setStatus("failed");
    }
  }
  return (
    <Button type="button" variant="outline" className="min-h-11 min-w-11" onClick={copy} aria-live="polite">
      {status === "copied" ? <Check /> : <Copy />}
      {status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : `Copy ${label}`}
    </Button>
  );
}

function CreateKeyDialog({ close }: { close: () => void }) {
  const client = useQueryClient();
  const [name, setName] = useState("");
  const [limit, setLimit] = useState("100");
  const [allowed, setAllowed] = useState<string[] | null>(null);
  const [secret, setSecret] = useState("");
  const domains = useQuery({ queryKey: ["domains"], queryFn: fetchDomains, refetchInterval: false });
  const active = domains.data?.filter(domain => domain.status === "active") ?? [];
  const create = useMutation({
    mutationFn: async () => {
      // Keep the one-time value out of both query and mutation results.
      const result = await createApiKey({ name, daily_limit: Number(limit), allowed_domains: allowed });
      setSecret(result.key);
    },
    gcTime: 0,
    onSuccess: () => client.invalidateQueries({ queryKey: ["api-keys"] }),
  });

  return (
    <Dialog open onOpenChange={open => { if (!open && !create.isPending) close(); }}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto sm:max-w-md"
        onInteractOutside={event => { if (secret) event.preventDefault(); }}
        onEscapeKeyDown={event => { if (secret) event.preventDefault(); }}>
        {secret ? (
          <>
            <DialogHeader>
              <DialogTitle>Save your API key</DialogTitle>
              <DialogDescription>This key is shown only once. Store it securely before closing.</DialogDescription>
            </DialogHeader>
            <code className="select-all rounded-lg border bg-canvas p-3 text-sm break-all">{secret}</code>
            <DialogFooter>
              <CopyButton label="API key" value={secret} />
              <Button className="min-h-11" onClick={close}>Done</Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Create API key</DialogTitle>
              <DialogDescription>Choose which domains this key can send from.</DialogDescription>
            </DialogHeader>
            <form className="grid min-w-0 grid-cols-1 gap-4" onSubmit={event => {
              event.preventDefault();
              if (!create.isPending) create.mutate();
            }}>
              <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
                <label className="min-w-0 space-y-1 font-medium">Name <span className="text-xs font-normal text-muted-foreground">(required)</span>
                  <Input className="min-h-11 focus-visible:ring-foreground/50" placeholder="e.g. Checkout" required maxLength={100}
                    value={name} onChange={event => setName(event.target.value)} />
                </label>
                <label className="min-w-0 space-y-1 font-medium">Daily limit
                  <Input className="min-h-11 focus-visible:ring-foreground/50" type="number" min={1} max={10000} required
                    value={limit} onChange={event => setLimit(event.target.value)} />
                </label>
              </div>
              <fieldset className="min-w-0">
                <legend className="mb-2 font-medium">Allowed domains</legend>
                <button type="button" aria-pressed={allowed === null} onClick={() => setAllowed(toggleDomain(allowed, null))}
                  className="flex min-h-11 w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left hover:bg-muted aria-pressed:bg-canvas">
                  <span>
                    <span className="block font-medium">All active domains</span>
                    <span className="text-xs text-muted-foreground">Includes domains activated later</span>
                  </span>
                  <span className="grid size-4 shrink-0 place-items-center rounded-full border border-muted-foreground">
                    {allowed === null && <span className="size-2 rounded-full bg-foreground" />}
                  </span>
                </button>
                {active.length > 0 && (
                  <>
                    <p className="mt-3 mb-1 text-xs text-muted-foreground">Or select individual domains</p>
                    <div className="max-h-44 divide-y overflow-y-auto">
                      {active.map(({ id, name }) => (
                        <button key={id} type="button" aria-pressed={!!allowed?.includes(name)}
                          className="flex min-h-11 w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-muted focus-visible:outline-offset-[-3px] aria-pressed:bg-canvas aria-pressed:font-medium"
                          onClick={() => setAllowed(toggleDomain(allowed, name))}>
                          <span className="[overflow-wrap:anywhere]">{name}</span>
                          <span className="grid size-4 shrink-0 place-items-center rounded border border-muted-foreground">
                            {allowed?.includes(name) && <Check className="size-3" />}
                          </span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
                {allowed?.length === 0 && <p role="alert" className="mt-2 text-sm">Select at least one domain.</p>}
                {domains.isError && <p role="alert">Could not load domains. Reopen to retry.</p>}
              </fieldset>
              {create.isError && <p role="alert">{create.error.message}</p>}
              <DialogFooter>
                <Button type="button" variant="outline" className="min-h-11" disabled={create.isPending}
                  onClick={close}>Cancel</Button>
                <Button type="submit" className="min-h-11" disabled={create.isPending || !name.trim() ||
                  allowed?.length === 0 || domains.isPending || domains.isError}>
                  {create.isPending ? "Creating…" : "Create key"}
                </Button>
              </DialogFooter>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RevokeDialog({ item, close }: { item: ApiKeyMetadata; close: () => void }) {
  const client = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => revokeApiKey(item.id),
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ["api-keys"] });
      close();
    },
  });
  return (
    <Dialog open onOpenChange={open => { if (!open && !revoke.isPending) close(); }}>
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Revoke API key?</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            Apps using {item.name} ({item.key_prefix}…) will immediately lose access. This cannot be undone.
          </DialogDescription>
        </DialogHeader>
        {revoke.isError && <p role="alert">{revoke.error.message}</p>}
        <DialogFooter>
          <Button className="min-h-11" variant="outline" disabled={revoke.isPending} onClick={close}>Cancel</Button>
          <Button className="min-h-11 text-red-800" variant="destructive" disabled={revoke.isPending} onClick={() => revoke.mutate()}>
            {revoke.isPending ? "Revoking…" : "Revoke key"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Status({ value }: { value: "Active" | "Revoked" | "Sent" | "Failed" }) {
  const color = value === "Failed" ? "bg-red-50 text-red-800"
    : value === "Revoked" ? "bg-muted text-muted-foreground" : "bg-emerald-50 text-emerald-800";
  return <span className={`rounded-full px-2 py-1 text-xs font-medium ${color}`}>{value}</span>;
}

function SwitchExamples() {
  const [language, setLanguage] = useState<"curl" | "node">("curl");
  const examples = resendExamples(window.location.origin);
  return (
    <SettingsPanel className="px-4 py-4 sm:px-5">
      <h3 className="text-sm font-medium">Switch from Resend</h3>
      <p className="mt-1 text-sm text-muted-foreground">
        Set RESEND_API_KEY to your new key. Replace the sample sender and recipient before sending.
      </p>
      <div className="mt-3 mb-2 flex items-center justify-between gap-2">
        <span className="font-medium">Environment</span>
        <CopyButton label="config" value={examples.environment} />
      </div>
      <code className="block rounded-lg bg-canvas p-3 text-xs [overflow-wrap:anywhere]">
        RESEND_BASE_URL=<wbr />{window.location.origin}
      </code>
      <div className="my-2 flex items-center justify-between gap-1">
        <div className="flex gap-1">
          {(["curl", "node"] as const).map(id => (
            <Button key={id} className="min-h-11 aria-pressed:underline aria-pressed:underline-offset-4" variant="ghost"
              aria-pressed={language === id} onClick={() => setLanguage(id)}>
              {id === "curl" ? "curl" : "Node.js"}
            </Button>
          ))}
        </div>
        <CopyButton key={language} label="code" value={examples[language]} />
      </div>
      <pre className="rounded-lg bg-canvas p-3 text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <code>{examples[language]}</code>
      </pre>
    </SettingsPanel>
  );
}

export function ApiKeysSettings() {
  const keys = useQuery({ queryKey: ["api-keys"], queryFn: fetchApiKeys, refetchInterval: false });
  const logs = useQuery({ queryKey: ["api-email-logs"], queryFn: fetchApiEmailLogs, refetchInterval: false });
  const [dialog, setDialog] = useState<"create" | ApiKeyMetadata | null>(null);
  const close = () => setDialog(null);

  return (
    <SettingsBlock id="api-keys-heading" title="Email API (Resend Compatible)"
      description="Manage API keys for transactional email outside your inbox."
      action={<Button className="min-h-11" onClick={() => setDialog("create")}><Plus />New key</Button>}>
      <div className="space-y-4 text-sm [overflow-wrap:anywhere]">
        <SettingsPanel className="divide-y">
          {keys.isPending && <p className="p-4">Loading keys…</p>}
          {keys.isError && <p className="p-4" role="alert">Could not load API keys.</p>}
          {keys.data?.length === 0 && <p className="p-4 text-muted-foreground sm:px-5">No API keys yet.</p>}
          {keys.data?.map(item => (
            <div key={item.id} className="flex items-start justify-between gap-3 px-4 py-4 sm:px-5">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{item.name}</span>
                  <Status value={item.revoked_at ? "Revoked" : "Active"} />
                </div>
                <code className="block text-xs text-muted-foreground">{item.key_prefix}…</code>
                <p>{item.allowed_domains?.join(", ") ?? "All active domains"}</p>
                <p className="text-xs leading-5 text-muted-foreground">
                  {item.daily_limit} per day · {item.last_used_at ? `Last used ${formatTime(item.last_used_at)}` : "Never used"}
                </p>
              </div>
              {!item.revoked_at && (
                <Button variant="outline" className="min-h-11" aria-label={`Revoke ${item.name}`}
                  onClick={() => setDialog(item)}>Revoke</Button>
              )}
            </div>
          ))}
        </SettingsPanel>

        <SettingsPanel className="divide-y">
          <div className="flex items-center justify-between gap-2 py-2 pr-2 pl-4 sm:pl-5">
            <h3 className="font-medium">Recent sends</h3>
            <Button variant="ghost" className="min-h-11 min-w-11" aria-label="Refresh keys and logs"
              disabled={logs.isFetching || keys.isFetching} onClick={() => { void keys.refetch(); void logs.refetch(); }}>
              <RefreshCw />
            </Button>
          </div>
          {logs.isPending && <p className="p-4">Loading sends…</p>}
          {logs.isError && <p className="p-4" role="alert">Could not load recent sends.</p>}
          {logs.data?.length === 0 && <p className="p-4 text-muted-foreground sm:px-5">No transactional emails yet.</p>}
          {logs.data?.map(log => (
            <div key={log.id} className="grid grid-cols-[1fr_auto] items-start gap-x-3 gap-y-1 px-4 py-3 sm:px-5">
              <p className="font-medium">{log.subject}</p>
              <Status value={log.status === "sent" ? "Sent" : "Failed"} />
              <p className="col-span-2 text-sm">{log.from_address} → {log.to_addresses.join(", ")}</p>
              <time className="col-span-2 text-xs text-muted-foreground" dateTime={log.created_at}>
                {formatTime(log.created_at)}
              </time>
            </div>
          ))}
        </SettingsPanel>
        <SwitchExamples />
      </div>
      {dialog === "create" ? <CreateKeyDialog close={close} /> : dialog && <RevokeDialog item={dialog} close={close} />}
    </SettingsBlock>
  );
}
