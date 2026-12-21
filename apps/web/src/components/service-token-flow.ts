/**
 * The issue / rotate flow of the platform service-tokens page, as a reducer
 * plus the one async step, so it is testable without a DOM. The token exists
 * only in the "reveal" state; "close" drops it.
 */
import { rotateInputFor, type ServiceTokenRow } from "@/lib/service-tokens";

export type TokenFlow =
  | { step: "idle" }
  | { step: "confirm"; row: ServiceTokenRow }
  | { step: "issuing"; row: ServiceTokenRow }
  | { step: "failed"; row: ServiceTokenRow; message: string }
  | { step: "reveal"; row: ServiceTokenRow; token: string };

export type TokenFlowAction =
  | { type: "ask"; row: ServiceTokenRow }
  | { type: "start" }
  | { type: "issued"; token: string }
  | { type: "failed"; message: string }
  | { type: "close" };

export const IDLE: TokenFlow = { step: "idle" };

export function tokenFlowReducer(state: TokenFlow, action: TokenFlowAction): TokenFlow {
  switch (action.type) {
    case "ask":
      // Never replace a token on screen, nor start a second issue mid-flight.
      return state.step === "idle" ? { step: "confirm", row: action.row } : state;
    case "start":
      return state.step === "confirm" || state.step === "failed"
        ? { step: "issuing", row: state.row }
        : state;
    case "issued":
      return state.step === "issuing"
        ? { step: "reveal", row: state.row, token: action.token }
        : state;
    case "failed":
      return state.step === "issuing"
        ? { step: "failed", row: state.row, message: action.message }
        : state;
    case "close":
      // A running issue cannot be cancelled half-way (the server may already
      // have stored the new token): its result still has to be shown.
      return state.step === "issuing" ? state : IDLE;
  }
}

/** rotateServiceTokenFn as useServerFn hands it out. */
export type RotateServiceToken = (opts: {
  data: ReturnType<typeof rotateInputFor>;
}) => Promise<{ ok: boolean; token: string }>;

/**
 * Call the rotation for `row` and move the flow on. The failure message is a
 * fixed sentence plus the server's own error text — the server function never
 * puts a token in an error.
 */
export async function issueServiceToken(
  row: ServiceTokenRow,
  rotate: RotateServiceToken,
  dispatch: (a: TokenFlowAction) => void,
): Promise<void> {
  dispatch({ type: "start" });
  try {
    const res = await rotate({ data: rotateInputFor(row) });
    if (!res?.ok || typeof res.token !== "string" || !res.token) {
      dispatch({ type: "failed", message: "The server did not return a token. Try again." });
      return;
    }
    dispatch({ type: "issued", token: res.token });
  } catch (e) {
    const reason = e instanceof Error && e.message ? ` ${e.message}` : "";
    dispatch({ type: "failed", message: `The token was not issued.${reason}` });
  }
}
