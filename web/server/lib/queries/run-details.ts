/**
 * Shared query function for fetching run details from PostgreSQL.
 * Used by both tRPC procedures and OpenAPI endpoints.
 */

import type { PrismaClient } from "@prisma/client";

export interface QueryRunDetailsParams {
  organizationId: string;
  runId: number;
  projectName?: string;
}

export interface RunDetails {
  id: number;
  name: string;
  number: number | null;
  displayId: string | null;
  status: string;
  tags: string[];
  config: unknown;
  systemMetadata: unknown;
  loggerSettings: unknown;
  statusMetadata: unknown;
  createdAt: Date;
  updatedAt: Date;
  statusUpdated: Date | null;
  projectName: string;
  externalId: string | null;
  forkedFromRunId: number | null;
  forkStep: number | null;
  creator: RunCreator;
  logNames: {
    logName: string;
    logType: string;
    logGroup: string | null;
  }[];
}

export interface RunCreator {
  name: string;
  email: string;
}

/** Prisma `select` for the user who created a run (same fields the web UI shows). */
export const runCreatorSelect = { name: true, email: true } as const;

/**
 * Get full run details including metadata and available log names.
 */
export async function queryRunDetails(
  prisma: PrismaClient,
  params: QueryRunDetailsParams
): Promise<RunDetails | null> {
  const { organizationId, runId, projectName } = params;

  const whereClause: {
    id: bigint;
    organizationId: string;
    project?: { name: string };
  } = {
    id: BigInt(runId),
    organizationId,
  };

  if (projectName) {
    whereClause.project = { name: projectName };
  }

  const run = await prisma.runs.findFirst({
    where: whereClause,
    include: {
      project: { select: { name: true, runPrefix: true } },
      creator: { select: runCreatorSelect },
      logs: {
        select: { logName: true, logType: true, logGroup: true },
        // Limit to 1000 unique log names - sufficient for all practical use cases.
        // Runs rarely have more than 100 unique log names; 1000 provides headroom.
        take: 1000,
      },
    },
  });

  if (!run) {
    return null;
  }

  const displayId = run.number != null && run.project.runPrefix
    ? `${run.project.runPrefix}-${run.number}`
    : null;

  return {
    id: Number(run.id),
    name: run.name,
    number: run.number,
    displayId,
    status: run.status,
    tags: run.tags,
    config: run.config,
    systemMetadata: run.systemMetadata,
    loggerSettings: run.loggerSettings,
    statusMetadata: run.statusMetadata,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    statusUpdated: run.statusUpdated,
    projectName: run.project.name,
    externalId: run.externalId,
    forkedFromRunId: run.forkedFromRunId != null ? Number(run.forkedFromRunId) : null,
    forkStep: run.forkStep != null ? Number(run.forkStep) : null,
    creator: { name: run.creator.name, email: run.creator.email },
    logNames: run.logs.map((log) => ({
      logName: log.logName,
      logType: log.logType,
      logGroup: log.logGroup,
    })),
  };
}
