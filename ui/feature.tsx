import { useMemo, useEffect, lazy } from "react";
import { SupportClient, supportEdition } from "./support";
import "./support.css";
export { supportEdition } from "./support";
export { useSupportTools } from "./useSupportTools";
export { SupportEntry } from "./SupportEntry";
export const SupportPage = lazy(() => import("./SupportPage").then(m => ({ default: m.SupportPage })));
export function useSupport(userId?: string) {
  const client = useMemo(() => new SupportClient(userId ?? "", supportEdition), [userId]);
  useEffect(() => {
    if (!userId) return;
    client.start();
    return () => client.dispose();
  }, [client, userId]);
  return client;
}
