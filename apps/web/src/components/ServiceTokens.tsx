import { useReducer } from "react";
import { Copy, KeyRound, RotateCcw } from "lucide-react";
import { toast } from "sonner";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SERVICE_TOKEN_SECRET_KEY, type ServiceTokenRow } from "@/lib/service-tokens";
import {
  IDLE,
  issueServiceToken,
  tokenFlowReducer,
  type RotateServiceToken,
} from "@/components/service-token-flow";

/**
 * Issue / rotate an internal service token from the platform console and show
 * it exactly once (Phase 9c). The token lives only in this component's
 * reducer state while the reveal dialog is open: closing the dialog or leaving
 * the page drops it. It never goes to the query cache, storage, the URL, a
 * toast or the console.
 */

/* ------------------------------------------------------------ pieces */

const when = (iso: string) => new Date(iso).toLocaleString();

export function ServiceTokenTable({
  rows,
  onRotate,
  disabled,
}: {
  rows: ServiceTokenRow[];
  onRotate: (row: ServiceTokenRow) => void;
  disabled?: boolean;
}) {
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border text-left text-xs text-muted-foreground">
          <th className="px-2 py-1 font-medium">Service</th>
          <th className="px-2 py-1 font-medium">Kubernetes secret</th>
          <th className="px-2 py-1 font-medium">Token</th>
          <th className="px-2 py-1 font-medium">Issued / rotated</th>
          <th className="px-2 py-1 font-medium">AI features</th>
          <th className="px-2 py-1" />
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr
            key={r.service}
            className="border-b border-border/60 last:border-0"
            data-service={r.service}
          >
            <td className="px-2 py-2">
              <div className="font-medium">{r.label}</div>
              <code className="text-xs text-muted-foreground">{r.service}</code>
            </td>
            <td className="px-2 py-2">
              {r.secret ? (
                <code className="text-xs">{r.secret}</code>
              ) : (
                <span className="text-xs text-muted-foreground">—</span>
              )}
            </td>
            <td className="px-2 py-2">
              {r.meta ? (
                <Badge variant="outline">Issued</Badge>
              ) : (
                <Badge variant="secondary">Not issued</Badge>
              )}
            </td>
            <td className="px-2 py-2 text-xs text-muted-foreground">
              {r.meta ? (
                <>
                  <div>Rotated {when(r.meta.rotatedAt)}</div>
                  {r.meta.rotatedByEmail ? <div>by {r.meta.rotatedByEmail}</div> : null}
                  {r.meta.createdAt !== r.meta.rotatedAt ? (
                    <div>First issued {when(r.meta.createdAt)}</div>
                  ) : null}
                </>
              ) : (
                "—"
              )}
            </td>
            <td className="px-2 py-2 text-xs text-muted-foreground">
              {r.meta?.allowedFeatures.length ? r.meta.allowedFeatures.join(", ") : "none"}
            </td>
            <td className="px-2 py-2 text-right">
              {r.rotatable ? (
                <Button
                  size="sm"
                  variant={r.meta ? "outline" : "default"}
                  disabled={disabled}
                  onClick={() => onRotate(r)}
                >
                  {r.meta ? (
                    <>
                      <RotateCcw className="size-4" /> Rotate
                    </>
                  ) : (
                    <>
                      <KeyRound className="size-4" /> Issue
                    </>
                  )}
                </Button>
              ) : null}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** What rotating does, said before the operator confirms. */
export function RotateWarning({ row }: { row: ServiceTokenRow }) {
  const target = row.secret ? `the ${row.secret} secret` : "that service's secret";
  return row.meta ? (
    <>
      Rotating replaces the token the app sends to <strong>{row.service}</strong>; the old one stops
      being sent within about a minute. Until {target} holds the new token and the service has
      restarted, the app&apos;s calls to it (shadow or on) fail with 401. The new token is shown
      once.
    </>
  ) : (
    <>
      Issues the token the app sends to <strong>{row.service}</strong>. Put it in {target} before
      the service leaves off. The token is shown once.
    </>
  );
}

/** The one-time view of a new token, with what to do next. */
export function TokenRevealBody({ row, token }: { row: ServiceTokenRow; token: string }) {
  const id = `service-token-${row.service}`;
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <Label htmlFor={id}>New token for {row.service}</Label>
        <div className="flex gap-2">
          <Input
            id={id}
            readOnly
            value={token}
            autoComplete="off"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
            className="font-mono text-xs"
            onFocus={(e) => e.currentTarget.select()}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(token);
                toast.success("Copied to the clipboard");
              } catch {
                toast.error("Copy failed — select the field and copy it by hand");
              }
            }}
          >
            <Copy className="size-4" /> Copy
          </Button>
        </div>
      </div>
      <p className="text-sm font-medium">
        This is the only time it is shown. The app keeps only an encrypted copy.
      </p>
      <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
        <li>
          Put it as the <code>{SERVICE_TOKEN_SECRET_KEY}</code> value of{" "}
          {row.secret ? <code>{row.secret}</code> : "this service's Kubernetes secret"} in the
          app&apos;s namespace, as the Python services section of the deploy guide describes.
        </li>
        <li>
          Replacing a token that a running service already uses: set the value to{" "}
          <code>NEW,OLD</code>, restart the service, and drop the old token at the next change.
        </li>
        <li>Until then, the app&apos;s calls to the service are refused with 401.</li>
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------ panel */

export function ServiceTokensPanel({
  rows,
  rotate,
  onIssued,
}: {
  rows: ServiceTokenRow[];
  rotate: RotateServiceToken;
  /** Refresh the metadata list (never handed the token). */
  onIssued?: () => void;
}) {
  const [flow, dispatch] = useReducer(tokenFlowReducer, IDLE);
  const asking = flow.step === "confirm" || flow.step === "issuing" || flow.step === "failed";

  return (
    <>
      <ServiceTokenTable
        rows={rows}
        disabled={flow.step !== "idle"}
        onRotate={(row) => dispatch({ type: "ask", row })}
      />

      <AlertDialog
        open={asking}
        onOpenChange={(open) => {
          if (!open) dispatch({ type: "close" });
        }}
      >
        {asking ? (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {flow.row.meta ? "Rotate" : "Issue"} the {flow.row.service} token?
              </AlertDialogTitle>
              <AlertDialogDescription>
                <RotateWarning row={flow.row} />
              </AlertDialogDescription>
            </AlertDialogHeader>
            {flow.step === "failed" ? (
              <p className="text-sm text-destructive" role="alert">
                {flow.message}
              </p>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogCancel disabled={flow.step === "issuing"}>Cancel</AlertDialogCancel>
              <Button
                variant={flow.row.meta ? "destructive" : "default"}
                disabled={flow.step === "issuing"}
                onClick={async () => {
                  await issueServiceToken(flow.row, rotate, dispatch);
                  onIssued?.();
                }}
              >
                {flow.step === "issuing"
                  ? "Issuing…"
                  : flow.row.meta
                    ? "Rotate token"
                    : "Issue token"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>

      <Dialog
        open={flow.step === "reveal"}
        onOpenChange={(open) => {
          if (!open) dispatch({ type: "close" });
        }}
      >
        {flow.step === "reveal" ? (
          <DialogContent
            // A stray click outside must not throw away a token that cannot be
            // shown again; Done (or the close button) does.
            onInteractOutside={(e) => e.preventDefault()}
          >
            <DialogHeader>
              <DialogTitle>Copy the {flow.row.service} token now</DialogTitle>
              <DialogDescription>
                Closing this dialog discards it from this page for good.
              </DialogDescription>
            </DialogHeader>
            <TokenRevealBody row={flow.row} token={flow.token} />
            <DialogFooter>
              <Button onClick={() => dispatch({ type: "close" })}>Done</Button>
            </DialogFooter>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}
