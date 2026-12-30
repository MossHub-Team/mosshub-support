import type { Response, Transport } from "./support";

/** Use from a host served by the desk origin, after session login. */
export const selfHostedTransport: Transport = async command => {
  const response = await fetch("/api", {
    method: "POST",
    credentials: "same-origin",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("Support API " + response.status);
  return (await response.json()) as Response;
};
