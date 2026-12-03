import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { platformAdminProcedure } from "../../../../lib/trpc";

// Generous ceiling so a typo can't write something absurd; raise if a real
// customer ever needs more.
const MAX_SEAT_OVERRIDE = 10_000;

/**
 * Grants an organization a seat cap independent of its plan. The override is
 * stored in its own column, which Stripe webhooks and plan changes never
 * write, so it persists until an admin clears it (seats: null).
 */
export const setSeatOverrideProcedure = platformAdminProcedure
  .input(
    z.object({
      organizationId: z.string(),
      seats: z.number().int().min(1).max(MAX_SEAT_OVERRIDE).nullable(),
    })
  )
  .mutation(async ({ ctx, input }) => {
    const subscription = await ctx.prisma.organizationSubscription.findUnique({
      where: { organizationId: input.organizationId },
      select: { id: true },
    });

    if (!subscription) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Organization has no subscription record",
      });
    }

    const updated = await ctx.prisma.organizationSubscription.update({
      where: { organizationId: input.organizationId },
      data: { seatOverride: input.seats },
      select: { maxMembers: true, seatOverride: true },
    });

    console.log(
      `[platform-admin] ${ctx.user.email} set seat override for organization ${input.organizationId} to ${input.seats ?? "none (plan cap)"}`
    );

    return updated;
  });
