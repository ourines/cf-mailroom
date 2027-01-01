import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation, useSearchParams } from "react-router";
import { Cloud, Link2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { disconnectCloudflare, fetchCloudflareStatus } from "../api";
import { cloudflareQueryOptions, oauthFeedback } from "../cloudflare";
import { SettingsBlock, SettingsPanel } from "./SettingsNavigation";

const statusKey = ["cloudflare", "status"];
export const zonesKey = ["cloudflare", "zones"];

export function useCloudflareConnection(enabled = true) {
  const [params, setParams] = useSearchParams();
  const [expired, setExpired] = useState(false);
  const [feedback, setFeedback] = useState(() => oauthFeedback(params));
  const client = useQueryClient();
  const status = useQuery({
    ...cloudflareQueryOptions,
    queryKey: statusKey,
    queryFn: fetchCloudflareStatus,
    enabled,
  });
  useEffect(() => {
    if (feedback && params.has("cf_oauth")) setParams(feedback.remaining, { replace: true });
  }, [feedback, params, setParams]);

  const disconnect = useMutation({
    mutationFn: disconnectCloudflare,
    onSuccess: () => {
      setFeedback(null);
      setExpired(false);
      client.removeQueries({ queryKey: zonesKey });
      client.setQueryData(statusKey, {
        ...status.data, connected: false, user_email: null, scopes: [], connected_at: null,
      });
    },
  });
  return { status, disconnect, feedback, expired, setExpired, clearFeedback: () => setFeedback(null) };
}

export function ConnectButton({ reconnect = false }: { reconnect?: boolean }) {
  const { pathname } = useLocation();
  const params = new URLSearchParams({ return_to: pathname });
  return (
    <Button asChild className="min-h-11 transition-transform active:scale-[0.97] motion-reduce:transition-none">
      <a href={"/api/cloudflare/oauth/start?" + params}>
        <Link2 aria-hidden="true" />
        {reconnect ? "Reconnect Cloudflare" : "Connect Cloudflare"}
      </a>
    </Button>
  );
}

export function CloudflareConnection({
  connection, busy = false,
}: { connection: ReturnType<typeof useCloudflareConnection>; busy?: boolean }) {
  const { status, disconnect, feedback } = connection;
  const account = status.data;
  return (
    <div className="min-w-0 text-sm">
      {feedback && !feedback.connected && (
        <p className="mb-2 text-destructive" role="alert">
          {feedback.message}
        </p>
      )}
      {status.isLoading ? (
        <p role="status" className="text-muted-foreground">Checking Cloudflare connection…</p>
      ) : status.isError ? (
        <div className="flex items-center justify-between gap-3">
          <p role="alert">Couldn’t check the Cloudflare connection.</p>
          <Button type="button" className="min-h-11" variant="outline" onClick={() => status.refetch()}>Retry</Button>
        </div>
      ) : !account?.configured ? (
        <p className="text-muted-foreground">Cloudflare OAuth isn’t configured. You can set up an inbox manually.</p>
      ) : account.connected ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 font-medium">
              <span className="flex items-center gap-2"><Cloud className="size-4" aria-hidden="true" />Cloudflare</span>
              {connection.expired ? (
                <Badge variant="destructive">Expired</Badge>
              ) : (
                <Badge className="bg-emerald-50 text-emerald-800" role="status">
                  {feedback?.connected ? "Just connected" : "Connected"}
                </Badge>
              )}
            </div>
            <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
              {account.user_email ?? "Worker · " + account.worker_name}
            </p>
          </div>
          <Button
            type="button" variant="outline" className="min-h-11 transition-transform active:scale-[0.97] motion-reduce:transition-none"
            disabled={busy || disconnect.isPending}
            onClick={() => {
              if (window.confirm("Disconnect Cloudflare for this workspace? Existing inboxes and routing rules will stay in place.")) {
                disconnect.mutate();
              }
            }}
          >
            {disconnect.isPending ? "Disconnecting…" : "Disconnect"}
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-44 flex-1 text-sm leading-5 text-muted-foreground">
            Connect to set up routing and sending for new inboxes.
          </p>
          <ConnectButton />
        </div>
      )}
      {disconnect.isError && <p role="alert" className="mt-2 text-destructive">Couldn’t disconnect. Try again.</p>}
    </div>
  );
}

export function CloudflareSettings() {
  const connection = useCloudflareConnection();
  return (
    <SettingsBlock id="cloudflare-heading" title="Cloudflare integration">
      <SettingsPanel className="p-4 sm:px-5">
        <CloudflareConnection connection={connection} />
      </SettingsPanel>
    </SettingsBlock>
  );
}
