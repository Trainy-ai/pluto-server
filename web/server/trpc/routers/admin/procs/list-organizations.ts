import { z } from "zod";
import { OrganizationRole, type Prisma } from "@prisma/client";
import { platformAdminProcedure } from "../../../../lib/trpc";
import {
  EDU_SUBSCRIPTION_ID,
  effectiveMaxMembers,
  needsBillingSetup,
} from "../../../../lib/stripe";

const PAGE_SIZE = 50;

export const listOrganizationsProcedure = platformAdminProcedure
  .input(
    z.object({
      // Matches org name, slug or id, or the email of any member.
      search: z.string().trim().max(200).optional(),
    })
  )
  .query(async ({ ctx, input }) => {
    const search = input.search;
    const where: Prisma.OrganizationWhereInput | undefined = search
      ? {
          OR: [
            { id: search },
            { name: { contains: search, mode: "insensitive" } },
            { slug: { contains: search, mode: "insensitive" } },
            {
              members: {
                some: {
                  user: { email: { contains: search, mode: "insensitive" } },
                },
              },
            },
          ],
        }
      : undefined;

    const organizations = await ctx.prisma.organization.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: PAGE_SIZE,
      select: {
        id: true,
        name: true,
        slug: true,
        createdAt: true,
        _count: { select: { members: true } },
        members: {
          where: { role: OrganizationRole.OWNER },
          orderBy: { createdAt: "asc" },
          take: 1,
          select: { user: { select: { name: true, email: true } } },
        },
        OrganizationSubscription: {
          select: {
            plan: true,
            stripeSubscriptionId: true,
            maxMembers: true,
            seatOverride: true,
          },
        },
      },
    });

    return organizations.map((organization) => {
      const subscription = organization.OrganizationSubscription;
      return {
        id: organization.id,
        name: organization.name,
        slug: organization.slug,
        createdAt: organization.createdAt,
        memberCount: organization._count.members,
        owner: organization.members[0]?.user ?? null,
        plan: subscription?.plan ?? null,
        isEducationPlan:
          subscription?.stripeSubscriptionId === EDU_SUBSCRIPTION_ID,
        needsBillingSetup: subscription
          ? needsBillingSetup(subscription)
          : false,
        // Seat cap: the plan's, the admin override (if any), and the one
        // accept-invite actually enforces.
        planMaxMembers: subscription?.maxMembers ?? null,
        seatOverride: subscription?.seatOverride ?? null,
        effectiveMaxMembers: subscription
          ? effectiveMaxMembers(subscription)
          : null,
      };
    });
  });
