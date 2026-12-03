import { router } from "../../../lib/trpc";
import { statusProcedure } from "./procs/status";
import { listOrganizationsProcedure } from "./procs/list-organizations";
import { createCheckoutSessionProcedure } from "./procs/create-checkout-session";
import { setSeatOverrideProcedure } from "./procs/set-seat-override";

export const adminRouter = router({
  status: statusProcedure,
  listOrganizations: listOrganizationsProcedure,
  createCheckoutSession: createCheckoutSessionProcedure,
  setSeatOverride: setSeatOverrideProcedure,
});
