import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { KeyRound } from "lucide-react";
import { useMemo } from "react";

import { LoadError, PageHeader } from "@/components/ats";
import { ServiceTokensPanel } from "@/components/ServiceTokens";
import { usePlatform } from "@/hooks/usePlatform";
import { listServiceTokens, rotateServiceTokenFn } from "@/lib/platform-service-tokens.functions";
import { serviceTokenRows } from "@/lib/service-tokens";

export const Route = createFileRoute("/platform_/service-tokens")({
  head: () => ({
    meta: [
      { title: "Platform console — Service tokens" },
      {
        name: "description",
        content:
          "Super-user page that issues and rotates the tokens the app uses to call its internal Python services. Each new token is shown once.",
      },
    ],
  }),
  component: PlatformServiceTokens,
});

/** Metadata only (no token, no ciphertext): safe for the query cache. */
const QUERY_KEY = ["platform_service_tokens"] as const;

function PlatformServiceTokens() {
  const qc = useQueryClient();
  const { isSuperUser, isLoading } = usePlatform();
  const fetchTokens = useServerFn(listServiceTokens);
  const rotate = useServerFn(rotateServiceTokenFn);
  const q = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => fetchTokens(),
    enabled: isSuperUser,
  });
  const rows = useMemo(() => serviceTokenRows(q.data ?? []), [q.data]);

  if (isLoading) return <p className="text-sm text-muted-foreground">Checking platform access…</p>;
  if (!isSuperUser) {
    return (
      <>
        <PageHeader
          eyebrow="Platform"
          title="Service tokens"
          description="Internal service credentials."
        />
        <section className="panel max-w-lg space-y-3 p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <KeyRound className="size-4 text-muted-foreground" /> Super-user access only
          </h2>
          <p className="text-sm text-muted-foreground">
            Service tokens are limited to the platform console&apos;s super users.
          </p>
        </section>
      </>
    );
  }

  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="Platform"
        title="Service tokens"
        description="The token the app presents when it calls each internal Python service. Issue one before a service leaves off, then put it in that service's Kubernetes secret. A new token is shown once; the app keeps only an encrypted copy, and every issue or rotation is written to the audit log."
      />
      {q.error ? (
        <LoadError onRetry={() => void q.refetch()} />
      ) : !q.data ? (
        <p className="text-sm text-muted-foreground">Loading…</p>
      ) : (
        <section className="panel p-4">
          <ServiceTokensPanel
            rows={rows}
            rotate={rotate}
            onIssued={() => void qc.invalidateQueries({ queryKey: QUERY_KEY })}
          />
          <p className="mt-3 text-xs text-muted-foreground">
            The three Python services call no AI feature, so their tokens allow none. Rotating
            changes what the app sends within about a minute; update the service&apos;s secret
            straight after, or its calls fail with 401.
          </p>
        </section>
      )}
    </div>
  );
}
