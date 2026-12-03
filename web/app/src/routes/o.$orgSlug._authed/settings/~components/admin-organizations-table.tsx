import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { trpcClient } from "@/utils/trpc";
import { Pencil, Zap } from "lucide-react";
import { useState } from "react";

type AdminOrganization = Awaited<
  ReturnType<typeof trpcClient.admin.listOrganizations.query>
>[number];

interface AdminOrganizationsTableProps {
  organizations: AdminOrganization[];
  pendingOrganizationId?: string;
  onUpgrade: (organizationId: string) => void;
  pendingSeatsOrganizationId?: string;
  onSetSeats: (organizationId: string, seats: number | null) => void;
}

export function AdminOrganizationsTable({
  organizations,
  pendingOrganizationId,
  onUpgrade,
  pendingSeatsOrganizationId,
  onSetSeats,
}: AdminOrganizationsTableProps) {
  return (
    <div className="rounded-lg border bg-card">
      <Table className="table-auto">
        <TableHeader>
          <TableRow>
            <TableHead>Organization</TableHead>
            <TableHead>Owner</TableHead>
            <TableHead className="text-right">Members</TableHead>
            <TableHead>Seats</TableHead>
            <TableHead>Plan</TableHead>
            <TableHead>Created</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {organizations.length === 0 ? (
            <TableRow>
              <TableCell colSpan={7} className="h-24 text-center text-muted-foreground">
                No organizations found.
              </TableCell>
            </TableRow>
          ) : (
            organizations.map((organization) => (
              <TableRow key={organization.id} data-testid="admin-org-row">
                <TableCell>
                  <div className="font-medium">{organization.name}</div>
                  <div className="font-mono text-xs text-muted-foreground">
                    {organization.slug}
                  </div>
                </TableCell>
                <TableCell>
                  {organization.owner ? (
                    <>
                      <div>{organization.owner.name}</div>
                      <div className="text-xs text-muted-foreground">
                        {organization.owner.email}
                      </div>
                    </>
                  ) : (
                    <span className="text-muted-foreground">No owner</span>
                  )}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {organization.memberCount}
                </TableCell>
                <TableCell>
                  <SeatsCell
                    organization={organization}
                    pending={pendingSeatsOrganizationId === organization.id}
                    onSave={(seats) => onSetSeats(organization.id, seats)}
                  />
                </TableCell>
                <TableCell>
                  <PlanBadge organization={organization} />
                </TableCell>
                <TableCell className="text-muted-foreground">
                  {new Date(organization.createdAt).toLocaleDateString()}
                </TableCell>
                <TableCell className="text-right">
                  {(organization.plan === "FREE" || organization.needsBillingSetup) &&
                    organization.owner && (
                    <Button
                      size="sm"
                      variant="outline"
                      loading={pendingOrganizationId === organization.id}
                      disabled={pendingOrganizationId !== undefined}
                      onClick={() => onUpgrade(organization.id)}
                    >
                      <Zap className="mr-1 h-3 w-3" />
                      Open checkout
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </div>
  );
}

function PlanBadge({ organization }: { organization: AdminOrganization }) {
  if (organization.plan === "PRO") {
    return (
      <Badge variant="default">
        {organization.isEducationPlan
          ? "Pro (edu)"
          : organization.needsBillingSetup
            ? "Pro (no billing)"
            : "Pro"}
      </Badge>
    );
  }
  if (organization.plan === "FREE") {
    return <Badge variant="secondary">Free</Badge>;
  }
  return <Badge variant="outline">No subscription</Badge>;
}

/**
 * Seat cap with an admin override editor. The override is stored separately
 * from the plan cap, so it survives plan changes until it is cleared here.
 */
function SeatsCell({
  organization,
  pending,
  onSave,
}: {
  organization: AdminOrganization;
  pending: boolean;
  onSave: (seats: number | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");

  if (organization.effectiveMaxMembers === null) {
    return <span className="text-muted-foreground">-</span>;
  }

  const parsed = Number(value);
  const isValid = value.trim() !== "" && Number.isInteger(parsed) && parsed >= 1;

  return (
    <div className="flex items-center gap-2">
      <span className="tabular-nums">{organization.effectiveMaxMembers}</span>
      {organization.seatOverride !== null && (
        <Badge
          variant="outline"
          title={`Plan cap is ${organization.planMaxMembers}`}
        >
          override
        </Badge>
      )}
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) {
            setValue(String(organization.effectiveMaxMembers));
          }
        }}
      >
        <PopoverTrigger asChild>
          <Button
            size="icon"
            variant="ghost"
            className="h-6 w-6"
            aria-label="Edit seats"
            data-testid="admin-org-edit-seats"
          >
            <Pencil className="h-3 w-3" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-64" align="start">
          <form
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (isValid) {
                onSave(parsed);
                setOpen(false);
              }
            }}
          >
            <div className="grid gap-1">
              <div className="text-sm font-medium">Seat override</div>
              <p className="text-xs text-muted-foreground">
                Plan cap is {organization.planMaxMembers}. An override persists
                across plan changes until cleared.
              </p>
            </div>
            <Input
              type="number"
              min={1}
              step={1}
              value={value}
              onChange={(event) => setValue(event.target.value)}
              data-testid="admin-org-seats-input"
            />
            <div className="flex justify-between gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={pending || organization.seatOverride === null}
                onClick={() => {
                  onSave(null);
                  setOpen(false);
                }}
              >
                Clear override
              </Button>
              <Button type="submit" size="sm" disabled={!isValid} loading={pending}>
                Save
              </Button>
            </div>
          </form>
        </PopoverContent>
      </Popover>
    </div>
  );
}
