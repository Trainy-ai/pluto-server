import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import {
  Prisma,
  RunGraphNodeType,
  RunLogType,
  RunStatus,
} from "@prisma/client";
import { sqidDecode, sqidEncode } from "../lib/sqid";
import { withApiKey } from "./middleware";
import { env } from "../lib/env";
import { getLogGroupName } from "../lib/utilts";
import {
  getOrgLimits,
  getDataUsageQuery,
  getFileDataUsageQuery,
} from "../trpc/routers/organization/routers/usage/procs/data-usage";
import { createContext } from "../lib/context";
import { searchRunIds } from "../lib/run-search";
import { clickhouse } from "../lib/clickhouse";
import {
  queryRunLogs,
  queryRunMetrics,
  queryRunFiles,
  queryRunDetails,
  queryAllProjects,
} from "../lib/queries";
import { runCreatorSelect } from "../lib/queries/run-details";
import { triggerLinearSyncForTags } from "../lib/linear-sync";
import { resolveForkParent, validateForkStep } from "../lib/fork-helpers";
import {
  queryDistinctMetrics,
  queryMetricSortedRunIds,
  queryHeartbeatSortedRunIds,
  queryHeartbeatFilteredRunIds,
  type MetricAggregation,
} from "../lib/queries/metric-summaries";
import type { prisma } from "../lib/prisma";
import type { ApiKey, Organization, User } from "@prisma/client";
import { extractAndUpsertColumnKeys } from "../lib/extract-column-keys";
import { MAX_TAGS_PER_RUN } from "../lib/limits";
import { dedupGroupTagsKeepLast, hasMultipleGroupTags } from "../lib/group-tag";
import { deepMerge } from "../lib/deep-merge";
import { generateRunPrefix, parseDisplayId } from "../lib/run-prefix";
import { transitionRunStatus, recordRunCreatedEvent } from "../lib/run-status";
import { attachFieldValues, queryFieldFilteredRunIds, queryFieldSortedRunIds, MAX_JSON_SORT_OFFSET, fieldFilterSchema, type FieldFilter } from "../trpc/routers/runs/procs/list-runs";
import { compileRunFilter, FilterError } from "../lib/queries/run-filter";

// Type for API key with relations
type ApiKeyWithRelations = ApiKey & {
  organization: Pick<Organization, "id" | "slug">;
  user: Pick<User, "id">;
};

// Extend Hono context types
type Env = {
  Variables: {
    prisma: typeof prisma;
    apiKey: ApiKeyWithRelations;
  };
};

const router = new OpenAPIHono<Env>();

// Common response schemas
const ErrorSchema = z.object({
  error: z.string(),
}).openapi("Error");

const SuccessSchema = z.object({
  success: z.boolean(),
}).openapi("Success");

// ============= Create Run =============
const createRunRoute = createRoute({
  method: "post",
  path: "/create",
  tags: ["Runs"],
  summary: "Create a new run",
  description: "Creates a new run in the specified project. If the project doesn't exist, it will be created. If externalId is provided and a run with that ID already exists, the existing run is returned (Neptune-style resume for multi-node distributed training).",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runName: z.string().openapi({ description: "Name of the run", example: "training-run-1" }),
            projectName: z.string().openapi({ description: "Name of the project", example: "my-project" }),
            externalId: z.string().min(1).optional().nullable().openapi({ description: "User-provided run ID for multi-node distributed training. If provided and a run with this ID exists, the existing run is returned.", example: "my-ddp-run-2024" }),
            tags: z.array(z.string()).max(MAX_TAGS_PER_RUN, { message: `A run can have at most ${MAX_TAGS_PER_RUN} tags` }).optional().nullable().openapi({ description: `Tags for the run (max ${MAX_TAGS_PER_RUN})`, example: ["experiment", "v1"] }),
            loggerSettings: z.string().optional().nullable().openapi({ description: "Logger settings as JSON string" }),
            systemMetadata: z.string().optional().nullable().openapi({ description: "System metadata as JSON string" }),
            config: z.string().optional().nullable().openapi({ description: "Run configuration as JSON string", example: '{"lr": 0.001}' }),
            createdAt: z.number().int().min(0).max(8640000000000000).optional().nullable().openapi({ description: "Creation timestamp in epoch milliseconds (backfill/migration)" }),
            updatedAt: z.number().int().min(0).max(8640000000000000).optional().nullable().openapi({ description: "Update timestamp in epoch milliseconds (backfill/migration)" }),
            forkRunId: z.number().optional().nullable().openapi({ description: "ID of the run to fork from. Creates a child run that inherits metrics up to forkStep." }),
            forkStep: z.number().optional().nullable().openapi({ description: "Step at which to fork. Required when forkRunId is provided. The child run inherits all metrics up to and including this step." }),
            inheritConfig: z.boolean().optional().nullable().openapi({ description: "Whether to inherit config from the parent run (default: true). Only applies when forkRunId is provided." }),
            inheritTags: z.boolean().optional().nullable().openapi({ description: "Whether to inherit tags from the parent run (default: false). Only applies when forkRunId is provided." }),
          }).openapi("CreateRunRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Run created successfully",
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the created run" }),
            number: z.number().nullable().openapi({ description: "Sequential run number within the project (for display IDs)" }),
            displayId: z.string().nullable().openapi({ description: "Human-readable display ID (e.g., 'MMP-1')" }),
            projectName: z.string().openapi({ description: "Name of the project" }),
            organizationSlug: z.string().openapi({ description: "Organization slug" }),
            url: z.string().openapi({ description: "URL to view the run" }),
            resumed: z.boolean().openapi({ description: "Whether an existing run was resumed (true) or a new run was created (false)" }),
            forkedFromRunId: z.number().nullable().optional().openapi({ description: "ID of the parent run this was forked from (null if not forked)" }),
            forkStep: z.number().nullable().optional().openapi({ description: "Step at which the fork occurred (null if not forked)" }),
          }).openapi("CreateRunResponse"),
        },
      },
    },
    400: {
      description: "Organization is at limit",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    500: {
      description: "Internal server error",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(createRunRoute.path, withApiKey);
router.openapi(createRunRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runName, projectName, externalId, tags, loggerSettings, systemMetadata, config, createdAt, updatedAt, forkRunId, forkStep, inheritConfig, inheritTags } = c.req.valid("json");

  // A caller may not send more than one `group:*` tag of their own in a
  // single request — that's a self-contradiction, so reject it up front
  // (mirrors the tRPC/UI rule) before any project upsert / run-number
  // increment. Inherited fork-parent group tags are exempt: they resolve
  // against the caller's explicit group via keep-last at create time below.
  if (hasMultipleGroupTags(tags ?? [])) {
    return c.json({ error: "A run can have at most one group:* tag." }, 400);
  }

  const ctx = await createContext({ hono: c });

  // Upsert project first (needed for both new and resumed runs)
  // Generate prefix on creation; existing projects keep their prefix
  const generatedPrefix = generateRunPrefix(projectName);
  const project = await ctx.prisma.projects.upsert({
    where: {
      organizationId_name: {
        organizationId: apiKey.organization.id,
        name: projectName,
      },
    },
    update: {},
    create: {
      name: projectName,
      organizationId: apiKey.organization.id,
      runPrefix: generatedPrefix,
      createdAt: createdAt != null ? new Date(createdAt) : new Date(),
      updatedAt: updatedAt != null ? new Date(updatedAt) : new Date(),
    },
    select: { id: true, runPrefix: true, nextRunNumber: true },
  });

  // Backfill prefix for existing projects that don't have one
  let projectRunPrefix = project.runPrefix;
  if (!projectRunPrefix) {
    await ctx.prisma.projects.update({
      // eslint-disable-next-line @mlop/require-org-scope -- project.id came from the upsert keyed by organizationId_name above
      where: { id: project.id },
      data: { runPrefix: generatedPrefix },
    });
    projectRunPrefix = generatedPrefix;
  }

  let run: { id: bigint; number: number | null } | null = null;
  let resumed = false;
  let resumedFromTerminal = false;

  // If externalId is provided, check if a run with this ID already exists (Neptune-style resume)
  if (externalId) {
    const existingRun = await ctx.prisma.runs.findFirst({
      where: {
        externalId,
        organizationId: apiKey.organization.id,
        projectId: project.id,
      },
      select: { id: true, number: true, status: true },
    });

    if (existingRun) {
      run = { id: existingRun.id, number: existingRun.number };
      resumed = true;
      resumedFromTerminal = existingRun.status !== RunStatus.RUNNING;
    }
  }

  // Validate fork parameters
  let resolvedForkRunId: bigint | null = null;
  let resolvedForkStep: bigint | null = null;
  let inheritedConfig: unknown = null;
  let inheritedTags: string[] = [];

  if (forkRunId && !resumed) {
    if (forkStep === undefined || forkStep === null) {
      return c.json({ error: "forkStep is required when forkRunId is provided" }, 400);
    }

    // Validate that the requested parent run exists and belongs to the same org+project
    const requestedParent = await ctx.prisma.runs.findFirst({
      where: {
        id: BigInt(forkRunId),
        organizationId: apiKey.organization.id,
        projectId: project.id,
      },
      select: {
        id: true,
        config: true,
        tags: true,
        forkedFromRunId: true,
        forkStep: true,
      },
    });

    if (!requestedParent) {
      return c.json({ error: "Fork parent run not found in this project" }, 400);
    }

    // Resolve lineage: walk up to find the ancestor that owns the forkStep
    const resolvedParent = await resolveForkParent(
      ctx.prisma, requestedParent, forkStep, apiKey.organization.id
    );

    resolvedForkRunId = resolvedParent.id;
    resolvedForkStep = BigInt(forkStep);

    // Validate forkStep against the resolved parent's actual max step
    const validationError = await validateForkStep(
      clickhouse, apiKey.organization.id, projectName, resolvedParent.id, forkStep
    );
    if (validationError) {
      return c.json({ error: validationError }, 400);
    }

    // Inherit config from the resolved parent if requested (default: true)
    if (inheritConfig !== false && resolvedParent.config && resolvedParent.config !== null) {
      inheritedConfig = resolvedParent.config;
    }

    // Inherit tags from the resolved parent if requested (default: false)
    if (inheritTags === true) {
      inheritedTags = resolvedParent.tags;
    }
  }

  // Create new run if not resuming
  if (!run) {
    // Check usage limits only when creating a new run
    const [tableUsage, fileUsage, orgLimits] = await Promise.all([
      getDataUsageQuery(ctx, apiKey.organization.id),
      getFileDataUsageQuery(ctx, apiKey.organization.id),
      getOrgLimits(ctx, apiKey.organization.id),
    ]);

    const totalUsage = tableUsage.reduce((acc, curr) => acc + curr.estimated_size_gb, 0) + fileUsage;

    if (totalUsage > orgLimits.dataUsageGB) {
      return c.json({ error: "Organization is at limit" }, 400);
    }

    try {
      const parsedLoggerSettings = loggerSettings && loggerSettings !== "null" ? JSON.parse(loggerSettings) : Prisma.DbNull;
      const parsedSystemMetadata = systemMetadata && systemMetadata !== "null" ? JSON.parse(systemMetadata) : Prisma.DbNull;
      const parsedConfig = config && config !== "null" ? JSON.parse(config) : Prisma.DbNull;

      // Atomically increment the project's run counter and create the run
      const updatedProject = await ctx.prisma.projects.update({
        // eslint-disable-next-line @mlop/require-org-scope -- project.id came from the upsert keyed by organizationId_name above
        where: { id: project.id },
        data: { nextRunNumber: { increment: 1 } },
        select: { nextRunNumber: true },
      });
      const runNumber = updatedProject.nextRunNumber - 1;

      // Merge inherited config with explicitly provided config (explicit wins)
      let finalConfig = parsedConfig;
      if (inheritedConfig && parsedConfig === Prisma.DbNull) {
        finalConfig = inheritedConfig;
      } else if (inheritedConfig && parsedConfig !== Prisma.DbNull) {
        // Shallow merge: explicit config overrides inherited keys
        finalConfig = { ...(inheritedConfig as Record<string, unknown>), ...(parsedConfig as Record<string, unknown>) };
      }

      // Merge inherited tags with explicit tags
      const explicitTags = tags || [];
      const mergedTags = inheritedTags.length > 0
        ? [...new Set([...inheritedTags, ...explicitTags])]
        : explicitTags;
      // Inherited (fork) group:* + explicit group:* is a legitimate
      // override, not a contradiction — the caller's own tags were already
      // validated to hold at most one group:* above, so any remaining
      // conflict is inherited-vs-explicit. Keep-last so the explicit /
      // W&B-derived tag clobbers the inherited one.
      const finalTags = dedupGroupTagsKeepLast(mergedTags);

      // Create the run and its initial `null -> RUNNING` status event
      // atomically so the timeline cannot miss the creation event if a
      // crash happens between the two writes.
      run = await ctx.prisma.$transaction(async (tx) => {
        const created = await tx.runs.create({
          data: {
            name: runName,
            number: runNumber,
            externalId: externalId || null,
            projectId: project.id,
            organizationId: apiKey.organization.id,
            tags: finalTags,
            status: RunStatus.RUNNING,
            loggerSettings: parsedLoggerSettings,
            systemMetadata: parsedSystemMetadata,
            config: finalConfig,
            createdById: apiKey.user.id,
            creatorApiKeyId: apiKey.id,
            forkedFromRunId: resolvedForkRunId,
            forkStep: resolvedForkStep,
            // Honor client-supplied historical timestamps (migration/backfill
            // tooling replaying runs recorded elsewhere). Note updatedAt is
            // @updatedAt in the schema, so later status updates bump it again.
            ...(createdAt != null ? { createdAt: new Date(createdAt) } : {}),
            ...(updatedAt != null ? { updatedAt: new Date(updatedAt) } : {}),
          },
          select: { id: true, number: true },
        });
        await recordRunCreatedEvent(tx, {
          runId: created.id,
          source: "api",
          apiKeyId: apiKey.id,
          actorId: apiKey.user.id,
          // Keep the status timeline consistent with a backfilled run row —
          // the implicit creation event carries the same historical moment.
          ...(createdAt != null ? { createdAt: new Date(createdAt) } : {}),
        });
        return created;
      });
    } catch (error) {
      if (error instanceof SyntaxError) {
        return c.json({ error: "Invalid JSON format in request body" }, 400);
      }

      // Handle race condition: another process created the run with same externalId first
      // This can happen in multi-node distributed training when multiple processes
      // call init() simultaneously with the same run_id
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002" &&
        externalId
      ) {
        const existingRun = await ctx.prisma.runs.findFirst({
          where: {
            externalId,
            organizationId: apiKey.organization.id,
            projectId: project.id,
          },
          select: { id: true, number: true, status: true },
        });
        if (existingRun) {
          run = { id: existingRun.id, number: existingRun.number };
          resumed = true;
          resumedFromTerminal = existingRun.status !== RunStatus.RUNNING;
        }
      }

      if (!run) {
        console.error("Failed to create run:", error);
        return c.json({ error: "Failed to create run" }, 500);
      }
    }
  }

  // Resumed runs coming from a terminal state need to be flipped back to
  // RUNNING so the SDK can keep logging. This mirrors /api/runs/resume but
  // covers the Neptune-style externalId path used by DDP multi-node restarts.
  if (resumed && resumedFromTerminal && run) {
    await transitionRunStatus(ctx.prisma, {
      runId: run.id,
      toStatus: RunStatus.RUNNING,
      source: "resume",
      organizationId: apiKey.organization.id,
      apiKeyId: apiKey.id,
      actorId: apiKey.user.id,
    });
  }

  // Fire-and-forget: cache column keys for fast search
  if (!resumed) {
    // New run — materialize whatever config/systemMetadata was provided.
    const parsedCfg = config && config !== "null" ? JSON.parse(config) : null;
    const parsedSm = systemMetadata && systemMetadata !== "null" ? JSON.parse(systemMetadata) : null;
    if (parsedCfg || parsedSm) {
      extractAndUpsertColumnKeys(
        ctx.prisma,
        apiKey.organization.id,
        project.id,
        parsedCfg,
        parsedSm,
        run.id
      ).catch((err) => {
        console.error("Failed to extract/upsert column keys on run creation:", err);
      });
    }
  } else {
    // Resumed run (old SDK path via externalId) — deep-merge any new config
    // into the existing run so data from other processes is not lost.
    const parsedCfg = config && config !== "null" ? JSON.parse(config) : null;
    if (parsedCfg && typeof parsedCfg === "object" && !Array.isArray(parsedCfg)) {
      const existingRun = await ctx.prisma.runs.findUnique({
        // eslint-disable-next-line @mlop/require-org-scope -- run.id came from the org-scoped externalId lookup or the creation above
        where: { id: run.id },
        select: { config: true, systemMetadata: true, projectId: true },
      });
      if (existingRun) {
        const existingConfig = (existingRun.config || {}) as Record<string, unknown>;
        const mergedConfig = deepMerge(existingConfig, parsedCfg);
        ctx.prisma.runs.update({
          // eslint-disable-next-line @mlop/require-org-scope -- run.id came from the org-scoped externalId lookup or the creation above
          where: { id: run.id },
          data: { config: mergedConfig as Prisma.InputJsonValue },
        }).then(() => {
          extractAndUpsertColumnKeys(
            ctx.prisma,
            apiKey.organization.id,
            existingRun.projectId,
            mergedConfig,
            existingRun.systemMetadata,
            run!.id
          ).catch((err) => {
            console.error("Failed to extract/upsert column keys on resumed run config merge:", err);
          });
        }).catch((err) => {
          console.error("Failed to merge config on resumed run:", err);
        });
      }
    }
  }

  const encodedRunId = sqidEncode(run.id);
  const runUrl = `${env.BETTER_AUTH_URL}/o/${apiKey.organization.slug}/projects/${encodeURIComponent(projectName)}/${encodedRunId}`;

  const displayId = run.number != null && projectRunPrefix
    ? `${projectRunPrefix}-${run.number}`
    : null;

  // Fire-and-forget Linear sync for any linear: tags on new runs
  if (!resumed && tags?.length) {
    triggerLinearSyncForTags(ctx.prisma, apiKey.organization.id, tags);
  }

  return c.json({
    runId: Number(run.id),
    number: run.number,
    displayId,
    projectName,
    organizationSlug: apiKey.organization.slug,
    url: runUrl,
    resumed,
    forkedFromRunId: resolvedForkRunId != null ? Number(resolvedForkRunId) : null,
    forkStep: resolvedForkStep != null ? Number(resolvedForkStep) : null,
  }, 200);
});

// ============= Resume Existing Run =============
const resumeRunRoute = createRoute({
  method: "post",
  path: "/resume",
  tags: ["Runs"],
  summary: "Resume an existing run",
  description: "Resumes an existing run, setting its status back to RUNNING. Returns the same response format as create. Use this when you want to log additional data (e.g., evaluation metrics) to a previously completed run. Provide exactly one of: runId (numeric), displayId (e.g., 'MMP-1'), or externalId (user-provided).",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().optional().openapi({ description: "Numeric ID of the run to resume", example: 123 }),
            displayId: z.string().optional().openapi({ description: "Human-readable display ID (e.g., 'MMP-1')", example: "MMP-1" }),
            externalId: z.string().optional().openapi({ description: "User-provided external ID", example: "my-training-run-v1" }),
            projectName: z.string().optional().openapi({ description: "Project name. Required when using externalId (which is scoped to a project). Optional but recommended with displayId to disambiguate when distinct project names share a run-prefix.", example: "my-project" }),
          }).refine(
            (data) => [data.runId, data.displayId, data.externalId].filter((v) => v !== undefined).length === 1,
            { message: "Provide exactly one of: runId, displayId, or externalId" },
          ).openapi("ResumeRunRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Run resumed successfully",
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the resumed run" }),
            number: z.number().nullable().openapi({ description: "Sequential run number within the project" }),
            displayId: z.string().nullable().openapi({ description: "Human-readable display ID (e.g., 'MMP-1')" }),
            projectName: z.string().openapi({ description: "Name of the project" }),
            organizationSlug: z.string().openapi({ description: "Organization slug" }),
            url: z.string().openapi({ description: "URL to view the run" }),
            resumed: z.boolean().openapi({ description: "Always true for this endpoint" }),
          }).openapi("ResumeRunResponse"),
        },
      },
    },
    400: {
      description: "Bad request",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Display ID is ambiguous across multiple projects; specify projectName",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(resumeRunRoute.path, withApiKey);
router.openapi(resumeRunRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const body = c.req.valid("json");

  const ctx = await createContext({ hono: c });
  const organizationId = apiKey.organization.id;

  let run: {
    id: bigint;
    number: number | null;
    status: string;
    project: { name: string; runPrefix: string | null };
  } | null = null;

  if (body.runId !== undefined) {
    // Lookup by numeric ID
    run = await ctx.prisma.runs.findFirst({
      where: { id: body.runId, organizationId },
      select: {
        id: true, number: true, status: true,
        project: { select: { name: true, runPrefix: true } },
      },
    });
  } else if (body.displayId !== undefined) {
    // Parse display ID (e.g., "MMP-1" → prefix "MMP", number 1)
    const parsed = parseDisplayId(body.displayId);
    if (!parsed) {
      return c.json({ error: "Invalid displayId format. Expected PREFIX-NUMBER (e.g., 'MMP-1')" }, 400);
    }
    // A display ID's prefix is derived from the project name and is not unique
    // across projects, so scope by projectName when provided and otherwise
    // detect cross-project ambiguity rather than silently resuming the wrong run.
    const matches = await ctx.prisma.runs.findMany({
      where: {
        number: parsed.number,
        organizationId,
        project: {
          runPrefix: parsed.prefix,
          ...(body.projectName ? { name: body.projectName } : {}),
        },
      },
      select: {
        id: true, number: true, status: true,
        project: { select: { name: true, runPrefix: true } },
      },
      orderBy: { id: "asc" },
      take: 2,
    });
    if (matches.length > 1) {
      const projectNames = matches.map((m) => m.project.name).join(", ");
      return c.json({
        error: `displayId '${body.displayId}' is ambiguous across multiple projects (e.g. ${projectNames}). Specify projectName to disambiguate.`,
      }, 409);
    }
    run = matches[0] ?? null;
  } else if (body.externalId !== undefined) {
    // Lookup by external ID (requires projectName since externalId is scoped to project)
    if (!body.projectName) {
      return c.json({ error: "projectName is required when using externalId" }, 400);
    }
    run = await ctx.prisma.runs.findFirst({
      where: {
        externalId: body.externalId,
        organizationId,
        project: { name: body.projectName, organizationId },
      },
      select: {
        id: true, number: true, status: true,
        project: { select: { name: true, runPrefix: true } },
      },
    });
  }

  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  // Set run status back to RUNNING so the SDK can log new data.
  // Only terminal-to-RUNNING transitions emit a timeline event; a resume
  // against an already-RUNNING run is a no-op.
  if (run.status !== RunStatus.RUNNING) {
    await transitionRunStatus(ctx.prisma, {
      runId: run.id,
      toStatus: RunStatus.RUNNING,
      source: "resume",
      organizationId,
      apiKeyId: apiKey.id,
      actorId: apiKey.user.id,
    });
  }

  const encodedRunId = sqidEncode(run.id);
  const projectName = run.project.name;
  const runUrl = `${env.BETTER_AUTH_URL}/o/${apiKey.organization.slug}/projects/${encodeURIComponent(projectName)}/${encodedRunId}`;

  const computedDisplayId = run.number != null && run.project.runPrefix
    ? `${run.project.runPrefix}-${run.number}`
    : null;

  return c.json({
    runId: Number(run.id),
    number: run.number,
    displayId: computedDisplayId,
    projectName,
    organizationSlug: apiKey.organization.slug,
    url: runUrl,
    resumed: true,
  }, 200);
});

// ============= Update Status =============
const updateStatusRoute = createRoute({
  method: "post",
  path: "/status/update",
  tags: ["Runs"],
  summary: "Update run status",
  description: "Updates the status of an existing run (e.g., RUNNING, COMPLETED, FAILED).",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the run", example: 123 }),
            status: z.nativeEnum(RunStatus).openapi({ description: "New status", example: "COMPLETED" }),
            statusMetadata: z.string().optional().nullable().openapi({ description: "Status metadata as JSON string" }),
            loggerSettings: z.string().optional().nullable().openapi({ description: "Logger settings to merge" }),
            statusUpdated: z.number().int().min(0).max(8640000000000000).optional().nullable().openapi({ description: "Status-change timestamp in epoch milliseconds (backfill/migration). When omitted, the server stamps now(). Migration tooling replaying a finished run should pass the run's original finish time so its Duration reflects the historical run length, not time-since-import." }),
          }).openapi("UpdateStatusRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Status updated successfully",
      content: { "application/json": { schema: SuccessSchema } },
    },
    400: {
      description: "Invalid JSON in request",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(updateStatusRoute.path, withApiKey);
router.openapi(updateStatusRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, status, statusMetadata, loggerSettings, statusUpdated } = c.req.valid("json");

  const run = await c.get("prisma").runs.findUnique({
    where: { id: runId, organizationId: apiKey.organization.id },
    select: { id: true, loggerSettings: true },
  });

  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  let updatedLoggerSettings = (run.loggerSettings || {}) as Record<string, unknown>;
  let loggerSettingsChanged = false;
  if (loggerSettings && loggerSettings !== "null") {
    try {
      const newLoggerSettings = JSON.parse(loggerSettings) as Record<string, unknown>;
      updatedLoggerSettings = deepMerge(updatedLoggerSettings, newLoggerSettings);
      loggerSettingsChanged = true;
    } catch (error) {
      return c.json({ error: "Invalid loggerSettings JSON" }, 400);
    }
  }

  let parsedStatusMetadata: Prisma.InputJsonValue | null | undefined = undefined;
  if (statusMetadata) {
    try {
      parsedStatusMetadata = JSON.parse(statusMetadata) as Prisma.InputJsonValue;
    } catch (error) {
      return c.json({ error: "Invalid statusMetadata JSON" }, 400);
    }
  } else if (statusMetadata === null) {
    parsedStatusMetadata = null;
  }

  await transitionRunStatus(c.get("prisma"), {
    runId: BigInt(runId),
    toStatus: status,
    source: "api",
    metadata: parsedStatusMetadata,
    loggerSettingsPatch: loggerSettingsChanged ? updatedLoggerSettings : undefined,
    // Historical finish time for migrated runs; undefined → transitionRunStatus stamps now().
    statusUpdated: statusUpdated != null ? new Date(statusUpdated) : undefined,
    organizationId: apiKey.organization.id,
    apiKeyId: apiKey.id,
    actorId: apiKey.user.id,
  });

  return c.json({ success: true }, 200);
});

// ============= Status History =============
const StatusEventSchema = z.object({
  id: z.string(),
  runId: z.number(),
  fromStatus: z.string().nullable(),
  toStatus: z.string(),
  source: z.string(),
  metadata: z.any().nullable(),
  actorId: z.string().nullable(),
  apiKeyId: z.string().nullable(),
  createdAt: z.string(),
});

const statusHistoryRoute = createRoute({
  method: "get",
  path: "/status/history",
  tags: ["Runs"],
  summary: "Get run status transition history",
  description:
    "Returns the ordered list of status transition events for a run " +
    "(oldest first). Includes implicit creation event, API-driven updates, " +
    "resumes, and backend-driven stale/threshold transitions.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      runId: z.coerce.number().openapi({ description: "Numeric run ID" }),
    }),
  },
  responses: {
    200: {
      description: "Status history",
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number(),
            events: z.array(StatusEventSchema),
          }).openapi("RunStatusHistoryResponse"),
        },
      },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(statusHistoryRoute.path, withApiKey);
router.openapi(statusHistoryRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId } = c.req.valid("query");
  const prisma = c.get("prisma");

  const run = await prisma.runs.findUnique({
    where: { id: runId, organizationId: apiKey.organization.id },
    select: { id: true },
  });
  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  const events = await prisma.runStatusEvent.findMany({
    where: { runId: run.id },
    // id is a deterministic tiebreaker: backfilled/replayed events can share a
    // createdAt (a migrated run stamps the creation and terminal events with
    // historical times), so createdAt alone leaves equal-timestamp events in an
    // arbitrary order.
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });

  return c.json({
    runId,
    events: events.map((e) => ({
      id: e.id.toString(),
      runId: Number(e.runId),
      fromStatus: e.fromStatus,
      toStatus: e.toStatus,
      source: e.source,
      metadata: e.metadata,
      actorId: e.actorId,
      apiKeyId: e.apiKeyId,
      createdAt: e.createdAt.toISOString(),
    })),
  }, 200);
});

// ============= Add Log Names =============
const addLogNameRoute = createRoute({
  method: "post",
  path: "/logName/add",
  tags: ["Runs"],
  summary: "Add log names to a run",
  description: "Adds new log names (metrics, console logs, etc.) to an existing run.",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the run" }),
            logName: z.array(z.string()).openapi({ description: "Log names to add", example: ["train/loss", "train/accuracy"] }),
            logType: z.nativeEnum(RunLogType).openapi({ description: "Type of log", example: "METRIC" }),
          }).openapi("AddLogNameRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Log names added successfully",
      content: { "application/json": { schema: SuccessSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(addLogNameRoute.path, withApiKey);
router.openapi(addLogNameRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, logName, logType } = c.req.valid("json");

  // First verify the run exists and belongs to this organization
  const run = await c.get("prisma").runs.findUnique({
    select: { id: true },
    where: { id: runId, organizationId: apiKey.organization.id },
  });

  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  // Query only the log names we're checking (not ALL logs for the run)
  // This prevents loading thousands of log records into memory
  const existingLogs = await c.get("prisma").runLogs.findMany({
    select: { logName: true },
    where: {
      runId: runId,
      logName: { in: logName },
    },
  });

  const existingLogNames = new Set(existingLogs.map((log) => log.logName));
  const logNamesToAdd = logName.filter((name) => !existingLogNames.has(name));

  if (logNamesToAdd.length > 0) {
    await c.get("prisma").runLogs.createMany({
      data: logNamesToAdd.map((name) => ({
        logName: name,
        runId: runId,
        logType: logType,
        logGroup: getLogGroupName(name),
      })),
      skipDuplicates: true, // Handle race conditions from concurrent requests
    });
  }

  return c.json({ success: true }, 200);
});

// ============= Update Tags =============
const updateTagsRoute = createRoute({
  method: "post",
  path: "/tags/update",
  tags: ["Runs"],
  summary: "Update run tags",
  description: "Replaces all tags on a run with the provided tags.",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the run" }),
            tags: z.array(z.string()).max(MAX_TAGS_PER_RUN, { message: `A run can have at most ${MAX_TAGS_PER_RUN} tags` }).openapi({ description: `New tags for the run (max ${MAX_TAGS_PER_RUN})`, example: ["production", "v2"] }),
          }).openapi("UpdateTagsRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Tags updated successfully",
      content: { "application/json": { schema: SuccessSchema } },
    },
    400: {
      description: "Invalid tags (e.g. more than one group:* tag)",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(updateTagsRoute.path, withApiKey);
router.openapi(updateTagsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, tags } = c.req.valid("json");

  // Fetch old tags before update so we can sync removed linear: tags
  const existingRun = await c.get("prisma").runs.findFirst({
    where: { id: runId, organizationId: apiKey.organization.id },
    select: { tags: true },
  });
  const previousTags = existingRun?.tags ?? [];

  // A run may carry at most one `group:*` tag. This path has no tag
  // inheritance (unlike /create), so the caller's array is authoritative —
  // reject a multi-group payload outright (mirrors the tRPC/UI rule)
  // rather than silently dropping tags.
  if (hasMultipleGroupTags(tags)) {
    return c.json({ error: "A run can have at most one group:* tag." }, 400);
  }
  const finalTags = tags;

  const result = await c.get("prisma").runs.updateMany({
    where: { id: runId, organizationId: apiKey.organization.id },
    data: { tags: finalTags },
  });

  if (result.count === 0) {
    return c.json({ error: "Run not found" }, 404);
  }

  // Fire-and-forget Linear sync for any linear: tags (including removed ones)
  triggerLinearSyncForTags(c.get("prisma"), apiKey.organization.id, finalTags, previousTags);

  return c.json({ success: true }, 200);
});

// ============= Update Notes =============
const updateNotesRoute = createRoute({
  method: "post",
  path: "/notes/update",
  tags: ["Runs"],
  summary: "Update run notes",
  description: "Updates the notes/description on a run. Set to null or empty string to clear.",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the run" }),
            notes: z.string().max(1000).nullable().openapi({ description: "Notes/description for the run (max 1000 chars). Set to null or empty string to clear." }),
          }).openapi("UpdateNotesRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Notes updated successfully",
      content: { "application/json": { schema: SuccessSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(updateNotesRoute.path, withApiKey);
router.openapi(updateNotesRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, notes } = c.req.valid("json");

  const result = await c.get("prisma").runs.updateMany({
    where: { id: runId, organizationId: apiKey.organization.id },
    data: { notes: notes || null },
  });

  if (result.count === 0) {
    return c.json({ error: "Run not found" }, 404);
  }

  return c.json({ success: true }, 200);
});

// ============= Update Config =============
const updateConfigRoute = createRoute({
  method: "post",
  path: "/config/update",
  tags: ["Runs"],
  summary: "Update run config",
  description: "Merges new configuration with existing run config. New keys override existing keys.",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the run" }),
            config: z.string().openapi({ description: "Configuration as JSON string", example: '{"model": "resnet50"}' }),
          }).openapi("UpdateConfigRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Config updated successfully",
      content: { "application/json": { schema: SuccessSchema } },
    },
    400: {
      description: "Invalid config JSON",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(updateConfigRoute.path, withApiKey);
router.openapi(updateConfigRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, config } = c.req.valid("json");

  const run = await c.get("prisma").runs.findUnique({
    where: { id: runId, organizationId: apiKey.organization.id },
  });

  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  let updatedConfig = (run.config || {}) as Record<string, unknown>;
  if (config && config !== "null") {
    try {
      const newConfig = JSON.parse(config);
      if (typeof newConfig !== "object" || newConfig === null || Array.isArray(newConfig)) {
        return c.json({ error: "Invalid config JSON: expected an object" }, 400);
      }
      updatedConfig = deepMerge(updatedConfig, newConfig as Record<string, unknown>);
    } catch (error) {
      return c.json({ error: "Invalid config JSON" }, 400);
    }
  }

  await c.get("prisma").runs.update({
    where: { id: runId, organizationId: apiKey.organization.id },
    data: {
      config: Object.keys(updatedConfig).length > 0 ? (updatedConfig as Prisma.InputJsonValue) : Prisma.DbNull,
    },
  });

  // Fire-and-forget: cache new column keys + field values from updated config
  extractAndUpsertColumnKeys(
    c.get("prisma"),
    apiKey.organization.id,
    run.projectId,
    updatedConfig,
    run.systemMetadata,
    run.id
  ).catch((err) => {
    console.error("Failed to extract/upsert column keys on config update:", err);
  });

  return c.json({ success: true }, 200);
});

// ============= List Runs with Search =============
const listRunsRoute = createRoute({
  method: "get",
  path: "/list",
  tags: ["Runs"],
  summary: "List runs with optional search and tag filtering",
  description: "Lists runs in a project with optional search using ILIKE substring matching. Supports tag filtering with OR logic (returns runs with ANY of the specified tags).",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      projectName: z.string().optional().openapi({ description: "Project name. Required unless `konduktorJob` is provided (which scopes to the org instead).", example: "my-project" }),
      search: z.string().optional().openapi({ description: "Search term for run names (substring match)", example: "training" }),
      tags: z.string().optional().openapi({ description: "Comma-separated list of tags to filter by (OR logic)", example: "baseline,experiment" }),
      limit: z.coerce.number().min(1).max(200).default(50).openapi({ description: "Maximum number of runs to return", example: 50 }),
      // Reverse lookup for runs launched on Konduktor: anchored-prefix
      // match on systemMetadata.konduktor.job_name. Accepts either the
      // full hashed ID (`train-model-db87`) — in which case the result
      // is 0-or-1 because Konduktor IDs are unique — or the YAML's base
      // name (`train-model`), which matches the family of every launch
      // sharing that base. Backed by an expression index using
      // `text_pattern_ops` (see migration 20260520000000_*); O(log N)
      // regardless of project size. Returns ALL matches; the agent layer
      // disambiguates when there's more than one.
      konduktorJobPrefix: z.string().optional().openapi({
        description: "Anchored prefix match on systemMetadata.konduktor.job_name. Accepts a full Konduktor job ID or a YAML base name (Konduktor appends a 4-char random suffix per launch). When provided, projectName becomes optional (search scopes to the org).",
        example: "mcp-konduktor-e2e",
      }),
      // Opt-in flag for the V8-heap CI probe. When true, attaches
      // `_flatConfig` / `_flatSystemMetadata` blobs per run — the same shape
      // tRPC runs.list produces for the frontend. Default false keeps the
      // response lean for SDK/MCP callers (back-compat preserved).
      includeFieldValues: z.coerce.boolean().optional().default(false).openapi({
        description: "When true, attach _flatConfig and _flatSystemMetadata to each run. Off by default for lean SDK responses.",
        example: false,
      }),
      // JSON-encoded array of {source, key} pairs. Only meaningful when
      // includeFieldValues=true. Empty array skips field-value fetch entirely.
      // Mirrors the tRPC runs.list `visibleColumns` input.
      visibleColumns: z.string().optional().openapi({
        description: "JSON-encoded array of {source:'config'|'systemMetadata', key:string}. Restricts _flatConfig/_flatSystemMetadata to the listed keys. Empty array = no field values.",
        example: '[{"source":"config","key":"lr"}]',
      }),
      // JSON-encoded array of structured field-filter terms. Each term has the
      // same shape the tRPC runs.list `fieldFilters` input accepts:
      //   {source:'config'|'systemMetadata', key, dataType:'text'|'number'|'date'|'option', operator, values:[]}
      // Operators mirror the table filter UI ("contains", "is", ">", etc.) and
      // are applied via the SAME indexed run_field_values builder the frontend
      // uses — no Mongo-style query language. Filters AND together.
      fieldFilters: z.string().optional().openapi({
        description: "JSON-encoded array of field-filter terms (see the FieldFilterTerm component for the structured shape and the full source/dataType/operator enums). Filters config.*/systemMetadata.* fields via the indexed run_field_values table; terms AND together. Operators (dataType-dependent): contains, does not contain, equals, is, is not, starts with, ends with, regex, is greater than/>, is less than/<, is greater than or equal to/>=, is less than or equal to/<=, is between, is not between, is before, is on or before, is after, is on or after, is any of, is none of, exists, not exists.",
        example: '[{"source":"config","key":"checkpoint.r2_prefix","dataType":"text","operator":"contains","values":["37a"]}]',
      }),
      // Ordering. A leading `-` means descending (a leading `+` or none means
      // ascending), mirroring the wandb `order` convention. Three families:
      //   1. Built-in columns: createdAt/updatedAt/name/status (snake_case
      //      created_at/updated_at accepted). An `id` tiebreaker is appended so
      //      offset pagination is deterministic.
      //   2. config/systemMetadata fields, wandb-style:
      //      `config.<key>.value` / `systemMetadata.<key>.value` (the trailing
      //      `.value` is stripped; the middle may itself be dotted, e.g.
      //      `config.checkpoint.r2_prefix.value`). Ordered via the indexed
      //      run_field_values table (shared with the tRPC runs.list path).
      //   3. Metric summaries: `summary_metrics.<name>` — ordered by the metric's
      //      LAST value (wandb summary semantics) from the pre-aggregated
      //      mlop_metric_summaries table (never raw points).
      // For (2) and (3) the candidate set matching all OTHER filters is resolved
      // first and capped at MAX_CUSTOM_SORT_CANDIDATES (10k) to bound work; sort
      // + offset/limit then apply within that set. `offset` is clamped to
      // MAX_JSON_SORT_OFFSET (100k).
      sort: z.string().optional().openapi({
        description: "Sort field with optional '-' (desc) or '+' (asc) prefix. Built-in: createdAt, updatedAt, name, status (snake_case accepted). heartbeat_at: last time the run logged data (computed on-demand from ClickHouse MAX(time); runs that never logged are excluded from the ordering). Config/sysmeta: config.<key>.value / systemMetadata.<key>.value. Metric: summary_metrics.<name> (LAST value). Default: createdAt desc. Invalid/unknown field → 400. For config/metric/heartbeat sorts the candidate set is capped at 10000 runs.",
        example: "-config.lr.value",
      }),
      offset: z.coerce.number().min(0).max(100000).optional().openapi({
        description: "Number of runs to skip before returning results (offset pagination). Combine with `limit` to page through results; `total` reports the full match count.",
        example: 0,
      }),
      status: z.string().optional().openapi({
        description: "Comma-separated run statuses to filter by (OR within the list). One or more of: RUNNING, COMPLETED, FAILED, TERMINATED, CANCELLED. Invalid values → 400.",
        example: "RUNNING,FAILED",
      }),
      // Heartbeat = the last time a run reported data (ClickHouse MAX(time) over
      // mlop_metrics; wandb's heartbeatAt). Filter runs whose heartbeat falls in
      // [heartbeatAfter, heartbeatBefore] — e.g. heartbeatBefore=<1h ago> finds
      // stale/zombie runs (interrupted spot jobs). Requires projectName (CH scope).
      // Runs that never logged data have no heartbeat and never match.
      heartbeatAfter: z.string().datetime().optional().openapi({
        description: "ISO-8601 timestamp; keep only runs whose last logged-data time (heartbeat) is at or after this. Requires projectName.",
        example: "2026-06-22T00:00:00Z",
      }),
      heartbeatBefore: z.string().datetime().optional().openapi({
        description: "ISO-8601 timestamp; keep only runs whose last logged-data time (heartbeat) is at or before this (i.e. stale). Requires projectName.",
        example: "2026-06-22T00:00:00Z",
      }),
      // wandb-compatible MongoDB-style query (JSON-encoded). Boolean $and/$or/$not
      // + leaf ops (eq, $ne, $gt/$gte/$lt/$lte, $in/$nin, $regex) over fields:
      // state/status, heartbeat_at, created_at/updated_at, name, tags,
      // config.<key>, summaryMetrics.<key>. The single OR-capable filter surface
      // the Pluto client uses; AND-ed with the other params. $or/$not and
      // heartbeat/metric leaves require projectName. Unknown field/op → 400.
      filter: z.string().optional().openapi({
        description: "JSON-encoded wandb-style filter query. Supports $and/$or/$not and leaf operators (eq, $ne, $gt/$gte/$lt/$lte, $in/$nin, $regex) over: state/status, heartbeat_at, created_at/updated_at, name, tags, config.<key>, summaryMetrics.<key>.",
        example: '{"$or":[{"state":"running"},{"heartbeat_at":{"$gte":"2026-06-22T00:00:00Z"}}]}',
      }),
    }),
  },
  responses: {
    200: {
      description: "List of runs",
      content: {
        "application/json": {
          schema: z.object({
            runs: z.array(z.object({
              id: z.number().openapi({ description: "Numeric run ID" }),
              name: z.string().openapi({ description: "Run name" }),
              number: z.number().nullable().openapi({ description: "Sequential run number within the project" }),
              displayId: z.string().nullable().openapi({ description: "Human-readable display ID (e.g., 'MMP-1')" }),
              projectName: z.string().openapi({ description: "Name of the project this run belongs to" }),
              status: z.string().openapi({ description: "Run status" }),
              tags: z.array(z.string()).openapi({ description: "Run tags" }),
              createdAt: z.string().openapi({ description: "Creation timestamp" }),
              _flatConfig: z.record(z.string(), z.unknown()).optional().openapi({ description: "Flattened config — only present when includeFieldValues=true" }),
              _flatSystemMetadata: z.record(z.string(), z.unknown()).optional().openapi({ description: "Flattened systemMetadata — only present when includeFieldValues=true" }),
            })).openapi("RunListItem"),
            total: z.number().openapi({ description: "Total count of matching runs" }),
          }).openapi("ListRunsResponse"),
        },
      },
    },
    400: {
      description: "Bad request (e.g. missing both projectName and konduktorJobPrefix)",
      content: { "application/json": { schema: ErrorSchema } },
    },
    401: {
      description: "Unauthorized",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(listRunsRoute.path, withApiKey);
router.openapi(listRunsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { projectName, search, tags: tagsParam, limit, includeFieldValues, visibleColumns: visibleColumnsRaw, konduktorJobPrefix, fieldFilters: fieldFiltersRaw, sort: sortRaw, offset, status: statusRaw, heartbeatAfter, heartbeatBefore, filter: filterRaw } = c.req.valid("query");
  const prisma = c.get("prisma");

  // Resolve ordering from the `sort` param. A leading `-` is descending, a
  // leading `+` (or no prefix) is ascending. Three families are accepted:
  //   - built-in columns (createdAt/updatedAt/name/status) → Prisma orderBy
  //   - config.<key>.value / systemMetadata.<key>.value    → run_field_values
  //   - summary_metrics.<name>                             → mlop_metric_summaries
  // Built-in sorts append an `id` tiebreaker so offset pagination is stable.
  // Custom (field/metric) sorts run through dedicated helpers further down.
  // Default: createdAt desc.
  const SORTABLE_COLUMNS: Record<string, "createdAt" | "updatedAt" | "name" | "status"> = {
    createdAt: "createdAt", created_at: "createdAt",
    updatedAt: "updatedAt", updated_at: "updatedAt",
    name: "name", status: "status",
  };
  // Cap the candidate set fed into a custom (config/metric) sort. Bounds the
  // PG id scan + the array passed to the helper so a huge project can't drag
  // the sort path into an unbounded scan. Mirrors the spirit of the tRPC
  // candidate pre-filter. Documented in the OpenAPI `sort` description.
  const MAX_CUSTOM_SORT_CANDIDATES = 10_000;

  type CustomSort =
    | { kind: "field"; source: "config" | "systemMetadata"; key: string; direction: "asc" | "desc" }
    | { kind: "metric"; metricName: string; direction: "asc" | "desc" }
    | { kind: "heartbeat"; direction: "asc" | "desc" };

  let orderBy: Prisma.RunsOrderByWithRelationInput[] = [{ createdAt: "desc" }, { id: "desc" }];
  let customSort: CustomSort | undefined;

  if (sortRaw) {
    const desc = sortRaw.startsWith("-");
    const rawField = sortRaw.startsWith("-") || sortRaw.startsWith("+") ? sortRaw.slice(1) : sortRaw;
    const direction = desc ? ("desc" as const) : ("asc" as const);

    if (rawField.startsWith("config.") || rawField.startsWith("systemMetadata.")) {
      // wandb-style `config.<key>.value` / `systemMetadata.<key>.value`. Strip
      // the source prefix and a trailing `.value`; what remains is the (possibly
      // dotted) key, e.g. config.checkpoint.r2_prefix.value → key
      // "checkpoint.r2_prefix".
      const source: "config" | "systemMetadata" = rawField.startsWith("config.") ? "config" : "systemMetadata";
      let key = rawField.slice(source.length + 1); // drop "config." / "systemMetadata."
      if (key.endsWith(".value")) {
        key = key.slice(0, -".value".length);
      }
      if (!key) {
        return c.json({ error: `invalid sort field '${rawField}'; expected ${source}.<key>.value` }, 400);
      }
      customSort = { kind: "field", source, key, direction };
    } else if (rawField.startsWith("summary_metrics.")) {
      const metricName = rawField.slice("summary_metrics.".length);
      if (!metricName) {
        return c.json({ error: `invalid sort field '${rawField}'; expected summary_metrics.<name>` }, 400);
      }
      customSort = { kind: "metric", metricName, direction };
    } else if (rawField === "heartbeat_at" || rawField === "heartbeatAt" || rawField === "heartbeat") {
      // wandb's `heartbeat_at` = last time the run reported data. There's no
      // materialized column for this; it's computed on-demand from ClickHouse
      // (MAX(time) over mlop_metrics) — the same signal the Python stale-run
      // monitor uses. Bounded by the candidate set like the metric sort.
      customSort = { kind: "heartbeat", direction };
    } else {
      const column = SORTABLE_COLUMNS[rawField];
      if (!column) {
        return c.json({ error: `invalid sort field '${rawField}'; allowed: createdAt, updatedAt, name, status, heartbeat_at, config.<key>.value, systemMetadata.<key>.value, summary_metrics.<name>` }, 400);
      }
      orderBy = [{ [column]: direction }, { id: direction }];
    }
  }

  // Parse fieldFilters if provided (JSON-encoded array of structured terms).
  // Validate against the same schema the tRPC runs.list input uses so malformed
  // terms are rejected up front (400) rather than producing surprising SQL.
  let fieldFilters: FieldFilter[] | undefined;
  if (fieldFiltersRaw) {
    let parsedFieldFilters: unknown;
    try {
      parsedFieldFilters = JSON.parse(fieldFiltersRaw);
    } catch {
      return c.json({ error: "fieldFilters must be a valid JSON array" }, 400);
    }
    const result = z.array(fieldFilterSchema).max(50).safeParse(parsedFieldFilters);
    if (!result.success) {
      return c.json({ error: "fieldFilters has invalid shape; expected array of {source, key, dataType, operator, values}" }, 400);
    }
    if (result.data.length > 0) {
      fieldFilters = result.data;
    }
  }

  // Parse tags from comma-separated string
  const tags = tagsParam ? tagsParam.split(",").map((t) => t.trim()).filter(Boolean) : [];

  // Parse visibleColumns if provided (JSON-encoded array of {source, key}).
  // Tolerates malformed JSON by treating it as unset — the caller just gets
  // the legacy full-blob behavior.
  let visibleColumns: { source: "config" | "systemMetadata"; key: string }[] | undefined;
  if (includeFieldValues && visibleColumnsRaw) {
    try {
      const parsed = JSON.parse(visibleColumnsRaw);
      if (Array.isArray(parsed)) {
        visibleColumns = parsed.filter(
          (v): v is { source: "config" | "systemMetadata"; key: string } =>
            v && typeof v === "object" &&
            (v.source === "config" || v.source === "systemMetadata") &&
            typeof v.key === "string",
        ).slice(0, 1000);
        // Defense-in-depth: cap at 1000 entries. Route already requires API
        // key auth, but a buggy authenticated client passing a huge array
        // would generate a massive Prisma OR clause and strain the DB.
        // Real frontend traffic is orders of magnitude below this cap.
      }
    } catch {
      // Ignore malformed input; fall through to unfiltered attach.
    }
  }

  // Resolve project scope. Required unless the caller is doing a Konduktor
  // job-name lookup, which is an org-wide search (job names are typically
  // globally unique within the org regardless of project).
  let projectId: bigint | undefined;
  if (projectName) {
    const project = await prisma.projects.findFirst({
      where: {
        name: projectName,
        organizationId: apiKey.organization.id,
      },
      select: { id: true },
    });

    if (!project) {
      return c.json({ runs: [], total: 0 }, 200);
    }
    projectId = project.id;
  } else if (!konduktorJobPrefix) {
    // Need at least one scoping filter — refuse to dump every run in the org.
    return c.json({ error: "projectName is required unless konduktorJobPrefix is provided" }, 400);
  }

  // If search is provided, get matching run IDs via search
  let searchMatchIds: bigint[] | undefined;
  if (search && search.trim()) {
    const matchIds = await searchRunIds(prisma, {
      organizationId: apiKey.organization.id,
      ...(projectId ? { projectId } : {}),
      search: search.trim(),
    });

    if (matchIds.length === 0) {
      return c.json({ runs: [], total: 0 }, 200);
    }

    searchMatchIds = matchIds;
  }

  // If fieldFilters are provided, resolve the matching run IDs via the SAME
  // indexed run_field_values builder the tRPC runs.list path uses, then feed
  // them into the existing Prisma query through `id: { in: ... }`. This avoids
  // re-implementing operator semantics in Prisma while keeping pagination,
  // tag/search/konduktor filters, and field-value enrichment intact.
  let fieldFilterMatchIds: bigint[] | undefined;
  if (fieldFilters) {
    const ffIds = await queryFieldFilteredRunIds(prisma, {
      organizationId: apiKey.organization.id,
      ...(projectId ? { projectId } : {}),
      fieldFilters,
    });
    if (ffIds.length === 0) {
      return c.json({ runs: [], total: 0 }, 200);
    }
    fieldFilterMatchIds = ffIds;
  }

  // Parse + validate status (comma-separated RunStatus values). Applied as a
  // Prisma `status: { in }` clause below (the query layer already supports it).
  let statuses: RunStatus[] | undefined;
  if (statusRaw) {
    const parsed = statusRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const invalid = parsed.filter((s) => !(s in RunStatus));
    if (invalid.length > 0) {
      return c.json({ error: `invalid status value(s): ${invalid.join(", ")}; allowed: ${Object.values(RunStatus).join(", ")}` }, 400);
    }
    if (parsed.length > 0) statuses = parsed as RunStatus[];
  }

  // AND every id-producing filter together into one `id: { in: ... }` clause.
  // bigint is a primitive, so Set membership works without string conversion.
  const intersect = (sets: bigint[][]): bigint[] =>
    sets.reduce((acc, s) => {
      const set = new Set(s);
      return acc.filter((id) => set.has(id));
    });

  const idSets: bigint[][] = [];
  if (searchMatchIds) idSets.push(searchMatchIds);
  if (fieldFilterMatchIds) idSets.push(fieldFilterMatchIds);

  // The search ∩ fieldFilter set (if any) bounds the heartbeat ClickHouse scan.
  const preHeartbeat = idSets.length > 0 ? intersect(idSets) : undefined;
  if (preHeartbeat && preHeartbeat.length === 0) {
    return c.json({ runs: [], total: 0 }, 200);
  }

  // Heartbeat filter: keep runs whose last logged-data time (ClickHouse
  // MAX(time)) is within [heartbeatAfter, heartbeatBefore]. Requires projectName
  // for scope (like the metric sort). Produces an id set AND-ed with the rest.
  if (heartbeatAfter || heartbeatBefore) {
    if (!projectName) {
      return c.json({ error: "heartbeatAfter/heartbeatBefore require projectName" }, 400);
    }
    const hbIds = await queryHeartbeatFilteredRunIds(clickhouse, {
      organizationId: apiKey.organization.id,
      projectName,
      ...(heartbeatAfter ? { after: heartbeatAfter } : {}),
      ...(heartbeatBefore ? { before: heartbeatBefore } : {}),
      ...(preHeartbeat ? { candidateRunIds: preHeartbeat.map((id) => Number(id)) } : {}),
    });
    if (hbIds.length === 0) {
      return c.json({ runs: [], total: 0 }, 200);
    }
    idSets.push(hbIds.map((id) => BigInt(id)));
  }

  // wandb-style `filter` AST: compile to a matching run-id set (set algebra over
  // per-leaf id sets across PG/ClickHouse), AND-ed with the other id filters.
  if (filterRaw) {
    let parsedFilter: unknown;
    try {
      parsedFilter = JSON.parse(filterRaw);
    } catch {
      return c.json({ error: "filter must be valid JSON" }, 400);
    }
    let filterIds: bigint[];
    try {
      filterIds = await compileRunFilter(parsedFilter, {
        prisma,
        organizationId: apiKey.organization.id,
        ...(projectId != null ? { projectId } : {}),
        ...(projectName ? { projectName } : {}),
      });
    } catch (e) {
      if (e instanceof FilterError) return c.json({ error: e.message }, 400);
      throw e;
    }
    if (filterIds.length === 0) {
      return c.json({ runs: [], total: 0 }, 200);
    }
    idSets.push(filterIds);
  }

  const combinedIdFilter: bigint[] | undefined =
    idSets.length > 0 ? intersect(idSets) : undefined;
  if (combinedIdFilter && combinedIdFilter.length === 0) {
    return c.json({ runs: [], total: 0 }, 200);
  }

  // Build where clause with optional tag filtering. konduktorJobPrefix
  // filters via Prisma's string_starts_with against the JSON path; the
  // text_pattern_ops expression index runs_konduktor_job_name_idx makes
  // this O(log N) instead of a sequential JSON scan.
  const whereClause = {
    organizationId: apiKey.organization.id,
    ...(projectId ? { projectId } : {}),
    ...(combinedIdFilter ? { id: { in: combinedIdFilter } } : {}),
    ...(statuses?.length ? { status: { in: statuses } } : {}),
    ...(tags.length > 0 ? { tags: { hasSome: tags } } : {}),
    ...(konduktorJobPrefix
      ? {
          systemMetadata: {
            path: ["konduktor", "job_name"],
            string_starts_with: konduktorJobPrefix,
          },
        }
      : {}),
  };

  // Get total count
  const total = await prisma.runs.count({ where: whereClause });

  // Per-run selection shared by the default and custom-sort paths. Pull the
  // project's runPrefix per run so displayId is correct in cross-project
  // lookups (e.g. konduktorJob without projectName).
  const runSelect = {
    id: true,
    name: true,
    number: true,
    status: true,
    tags: true,
    createdAt: true,
    project: { select: { name: true, runPrefix: true } },
  } as const;

  type ListRun = Prisma.RunsGetPayload<{ select: typeof runSelect }>;
  let runs: ListRun[];

  if (customSort) {
    // ── Custom (config/systemMetadata/metric) ordering ──────────────────
    // Ordering can't be expressed as a Prisma orderBy, so we: (1) resolve the
    // candidate id set matching every OTHER filter (org/project/tags/search/
    // fieldFilters/konduktor) via `whereClause`, capped to bound work; (2) hand
    // those ids to the shared sort helper (config) or ClickHouse summaries
    // helper (metric) which applies ordering + offset + limit; (3) re-fetch the
    // resulting page and reorder in JS to match the helper's id order.
    const candidates = await prisma.runs.findMany({
      where: whereClause,
      select: { id: true },
      take: MAX_CUSTOM_SORT_CANDIDATES,
    });
    const candidateIds = candidates.map((r) => r.id);

    if (candidateIds.length === 0) {
      return c.json({ runs: [], total }, 200);
    }

    // Clamp offset the same way the tRPC custom-sort paths do.
    const clampedOffset = Math.min(offset ?? 0, MAX_JSON_SORT_OFFSET);

    let pageIds: bigint[];
    if (customSort.kind === "field") {
      pageIds = await queryFieldSortedRunIds(prisma, {
        organizationId: apiKey.organization.id,
        source: customSort.source,
        key: customSort.key,
        direction: customSort.direction,
        limit,
        offset: clampedOffset,
        idFilter: candidateIds,
      });
    } else if (customSort.kind === "metric") {
      // Metric sort reads the pre-aggregated mlop_metric_summaries via the
      // shared helper. It is keyed by projectName, so a project scope is
      // required (a konduktorJobPrefix-only org-wide call cannot metric-sort).
      if (!projectName) {
        return c.json({ error: "summary_metrics.* sort requires projectName" }, 400);
      }
      const sortedRows = await queryMetricSortedRunIds(clickhouse, {
        organizationId: apiKey.organization.id,
        projectName,
        sortLogName: customSort.metricName,
        sortAggregation: "LAST",
        sortDirection: customSort.direction === "asc" ? "ASC" : "DESC",
        limit,
        offset: clampedOffset,
        candidateRunIds: candidateIds.map((id) => Number(id)),
      });
      pageIds = sortedRows.map((r) => BigInt(r.runId));
    } else {
      // Heartbeat sort: MAX(time) over mlop_metrics, computed on-demand. Scoped
      // to the candidate set (and projectName when present); runs that have
      // never logged are absent from the ordering. projectName is optional here
      // because the query is bounded by the candidate ids regardless.
      const sortedRows = await queryHeartbeatSortedRunIds(clickhouse, {
        organizationId: apiKey.organization.id,
        ...(projectName ? { projectName } : {}),
        sortDirection: customSort.direction === "asc" ? "ASC" : "DESC",
        limit,
        offset: clampedOffset,
        candidateRunIds: candidateIds.map((id) => Number(id)),
      });
      pageIds = sortedRows.map((r) => BigInt(r.runId));
    }

    if (pageIds.length === 0) {
      return c.json({ runs: [], total }, 200);
    }

    const fetched = await prisma.runs.findMany({
      // eslint-disable-next-line @mlop/require-org-scope -- pageIds are a subset of candidateIds, produced by the org-scoped query above
      where: { id: { in: pageIds } },
      select: runSelect,
    });
    // Reorder to match the helper's id order (findMany does not preserve it).
    const idOrder = new Map(pageIds.map((id, i) => [id, i]));
    fetched.sort((a, b) => (idOrder.get(a.id) ?? 0) - (idOrder.get(b.id) ?? 0));
    runs = fetched;
  } else {
    // ── Built-in column ordering ────────────────────────────────────────
    runs = await prisma.runs.findMany({
      where: whereClause,
      orderBy,
      ...(offset ? { skip: offset } : {}),
      take: limit,
      select: runSelect,
    });
  }

  // Optional flat-blob enrichment — the failure surface the V8-heap CI probe
  // exercises. `attachFieldValues` is the same helper tRPC runs.list uses, so
  // this endpoint reflects whatever trim behavior (or lack thereof) lives
  // there. Pre-fix: 2-arg signature, visibleColumns silently ignored by JS,
  // returns full blobs → probe OOMs. Post-fix (once the `visibleColumns`
  // support lands in attachFieldValues): 3-arg signature, respects the
  // trim, returns empty blobs when visibleColumns=[] → probe passes.
  //
  // The function cast is intentional and CI-only: papers over the pre-fix
  // TypeScript signature so this code compiles cleanly on main before the
  // fix lands. JavaScript ignores extra args at runtime — no behavioral risk.
  type BaseRun = typeof runs extends Array<infer U> ? U : never;
  type EnrichedRun = BaseRun & {
    _flatConfig?: Record<string, unknown>;
    _flatSystemMetadata?: Record<string, unknown>;
  };
  type AttachFn = (
    prisma: unknown,
    runs: BaseRun[],
    visibleColumns?: { source: "config" | "systemMetadata"; key: string }[],
  ) => Promise<EnrichedRun[]>;

  const enriched: EnrichedRun[] = includeFieldValues
    ? await (attachFieldValues as unknown as AttachFn)(prisma, runs, visibleColumns)
    : runs;

  return c.json({
    runs: enriched.map((run) => ({
      id: Number(run.id),
      name: run.name,
      number: run.number,
      displayId: run.number != null && run.project?.runPrefix
        ? `${run.project.runPrefix}-${run.number}`
        : null,
      projectName: run.project?.name ?? "",
      status: run.status,
      tags: run.tags,
      createdAt: run.createdAt.toISOString(),
      ...(includeFieldValues
        ? {
            _flatConfig: run._flatConfig as Record<string, unknown> | undefined,
            _flatSystemMetadata: run._flatSystemMetadata as Record<string, unknown> | undefined,
          }
        : {}),
    })),
    total,
  }, 200);
});

// ============= Model Graph Schemas =============
const modelGraphNodeSchema = z.object({
  type: z.string(),
  depth: z.number().int(),
  order: z.number().int().optional(),
  label: z.string().optional(),
  node_id: z.string().optional(),
  node_type: z.nativeEnum(RunGraphNodeType).optional(),
  inst_id: z.string().optional(),
  args: z.array(z.any()).optional(),
  kwargs: z.record(z.string(), z.any()).optional(),
  params: z.record(z.string(), z.array(z.number())).optional(),
  edges: z.array(z.array(z.string())).optional(),
});

const modelGraphDataSchema = z.object({
  format: z.string(),
  nodes: z.record(z.string(), modelGraphNodeSchema),
});

// ============= Create Model Graph =============
const createModelGraphRoute = createRoute({
  method: "post",
  path: "/modelGraph/create",
  tags: ["Runs"],
  summary: "Create model graph",
  description: "Creates a model graph visualization for a run, including nodes and edges.",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric ID of the run" }),
            graph: modelGraphDataSchema.openapi({ description: "Graph data with nodes and edges" }),
          }).openapi("CreateModelGraphRequest"),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Model graph created successfully",
      content: { "application/json": { schema: SuccessSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(createModelGraphRoute.path, withApiKey);
router.openapi(createModelGraphRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, graph } = c.req.valid("json");

  const run = await c.get("prisma").runs.findUnique({
    where: { id: runId, organizationId: apiKey.organization.id },
  });

  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  // Collect all nodes and edges for bulk insert
  const nodesToCreate: Array<{
    runId: typeof runId;
    name: string;
    type: string;
    order?: number;
    depth: number;
    label?: string;
    nodeId?: string;
    nodeType?: RunGraphNodeType;
    instId?: string;
    args?: any[];
    kwargs?: Record<string, any>;
    params?: Record<string, number[]>;
  }> = [];
  const edgesToCreate: Array<{
    runId: typeof runId;
    sourceId: string;
    targetId: string;
  }> = [];

  for (const [name, node] of Object.entries(graph.nodes)) {
    nodesToCreate.push({
      runId,
      name,
      type: node.type,
      order: node.order,
      depth: node.depth,
      label: node.label,
      nodeId: node.node_id,
      nodeType: node.node_type,
      instId: node.inst_id,
      args: node.args,
      kwargs: node.kwargs,
      params: node.params,
    });

    if (node.edges) {
      for (const [sourceId, targetId] of node.edges) {
        edgesToCreate.push({ runId, sourceId, targetId });
      }
    }
  }

  // Bulk insert using transaction
  await c.get("prisma").$transaction([
    c.get("prisma").runGraphNode.createMany({ data: nodesToCreate }),
    c.get("prisma").runGraphEdge.createMany({ data: edgesToCreate }),
  ]);

  return c.json({ success: true }, 200);
});

// ============= MCP API Endpoints =============

// ============= Validate API Key =============
const validateApiKeyRoute = createRoute({
  method: "get",
  path: "/auth/validate",
  tags: ["Auth"],
  summary: "Validate API key",
  description: "Validates the API key and returns organization information. Used by MCP clients to verify credentials.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: "API key is valid",
      content: {
        "application/json": {
          schema: z.object({
            valid: z.boolean(),
            organization: z.object({
              id: z.string(),
              slug: z.string(),
            }),
            user: z.object({
              id: z.string(),
            }),
          }).openapi("ValidateApiKeyResponse"),
        },
      },
    },
    401: {
      description: "Invalid API key",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(validateApiKeyRoute.path, withApiKey);
router.openapi(validateApiKeyRoute, async (c) => {
  const apiKey = c.get("apiKey");
  return c.json({
    valid: true,
    organization: {
      id: apiKey.organization.id,
      slug: apiKey.organization.slug,
    },
    user: {
      id: apiKey.user.id,
    },
  }, 200);
});

// ============= Get Run Details =============
const RunCreatorSchema = z.object({
  name: z.string().openapi({ description: "Display name of the user who created the run" }),
  email: z.string().openapi({ description: "Email of the user who created the run" }),
}).openapi("RunCreator", { description: "The user who created the run (the owner of the API key used to create it)" });

const getRunDetailsRoute = createRoute({
  method: "get",
  path: "/details/{runId}",
  tags: ["Runs"],
  summary: "Get full run details",
  description: "Returns complete run information including config, metadata, tags, status, and available log names.",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({
      runId: z.coerce.number().openapi({ description: "Numeric run ID" }),
    }),
  },
  responses: {
    200: {
      description: "Run details",
      content: {
        "application/json": {
          schema: z.object({
            id: z.number(),
            name: z.string(),
            number: z.number().nullable().openapi({ description: "Sequential run number within the project" }),
            displayId: z.string().nullable().openapi({ description: "Human-readable display ID (e.g., 'MMP-1')" }),
            status: z.string(),
            tags: z.array(z.string()),
            config: z.any().nullable(),
            systemMetadata: z.any().nullable(),
            loggerSettings: z.any().nullable(),
            statusMetadata: z.any().nullable(),
            createdAt: z.string(),
            updatedAt: z.string(),
            statusUpdated: z.string().nullable(),
            projectName: z.string(),
            externalId: z.string().nullable(),
            forkedFromRunId: z.number().nullable(),
            forkStep: z.number().nullable(),
            creator: RunCreatorSchema,
            logNames: z.array(z.object({
              logName: z.string(),
              logType: z.string(),
              logGroup: z.string().nullable(),
            })),
          }).openapi("RunDetailsResponse"),
        },
      },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use("/details/:runId", withApiKey);
router.openapi(getRunDetailsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId } = c.req.valid("param");
  const prisma = c.get("prisma");

  const run = await queryRunDetails(prisma, {
    organizationId: apiKey.organization.id,
    runId,
  });

  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  return c.json({
    id: run.id,
    name: run.name,
    number: run.number,
    displayId: run.displayId,
    status: run.status,
    tags: run.tags,
    config: run.config,
    systemMetadata: run.systemMetadata,
    loggerSettings: run.loggerSettings,
    statusMetadata: run.statusMetadata,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    statusUpdated: run.statusUpdated?.toISOString() ?? null,
    projectName: run.projectName,
    externalId: run.externalId,
    forkedFromRunId: run.forkedFromRunId,
    forkStep: run.forkStep,
    creator: run.creator,
    logNames: run.logNames,
  }, 200);
});

// ============= Get Run Details by Display ID =============
const getRunByDisplayIdRoute = createRoute({
  method: "get",
  path: "/details/by-display-id/{displayId}",
  tags: ["Runs"],
  summary: "Get run details by display ID",
  description: "Resolves a human-readable display ID (e.g., 'MMP-1') to a run and returns its details.",
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({
      displayId: z.string().openapi({ description: "Display ID in PREFIX-NUMBER format (e.g., 'MMP-1')" }),
    }),
    query: z.object({
      projectName: z.string().optional().openapi({ description: "Name of the project the run belongs to. A display ID's prefix is derived from its project name, so distinct names (e.g. 'monitor_tests' and 'monitor-tests') can collapse to the same prefix and make the display ID ambiguous across projects. Provide this to resolve to the intended project; omit it only when the display ID is known to be unique." }),
    }),
  },
  responses: {
    200: {
      description: "Run details",
      content: {
        "application/json": {
          schema: z.object({
            id: z.number(),
            name: z.string(),
            number: z.number().nullable(),
            displayId: z.string().nullable(),
            status: z.string(),
            tags: z.array(z.string()),
            config: z.any().nullable(),
            systemMetadata: z.any().nullable(),
            loggerSettings: z.any().nullable(),
            statusMetadata: z.any().nullable(),
            createdAt: z.string(),
            updatedAt: z.string(),
            statusUpdated: z.string().nullable(),
            projectName: z.string(),
            externalId: z.string().nullable(),
            creator: RunCreatorSchema,
            logNames: z.array(z.object({
              logName: z.string(),
              logType: z.string(),
              logGroup: z.string().nullable(),
            })),
          }).openapi("RunDetailsByDisplayIdResponse"),
        },
      },
    },
    400: {
      description: "Invalid display ID format",
      content: { "application/json": { schema: ErrorSchema } },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
    409: {
      description: "Display ID is ambiguous across multiple projects; specify projectName",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use("/details/by-display-id/:displayId", withApiKey);
router.openapi(getRunByDisplayIdRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { displayId } = c.req.valid("param");
  const { projectName } = c.req.valid("query");
  const prismaClient = c.get("prisma");
  const organizationId = apiKey.organization.id;

  const parsed = parseDisplayId(displayId);
  if (!parsed) {
    return c.json({ error: "Invalid display ID format. Expected PREFIX-NUMBER (e.g., 'MMP-1')" }, 400);
  }

  // A display ID resolves to (runPrefix, number), but runPrefix is derived from
  // the project name and is NOT unique across projects. When projectName is
  // supplied we scope to that project; otherwise we fetch up to two candidates
  // to detect (and refuse to silently guess on) cross-project ambiguity.
  const runs = await prismaClient.runs.findMany({
    where: {
      number: parsed.number,
      organizationId,
      project: {
        runPrefix: parsed.prefix,
        ...(projectName ? { name: projectName } : {}),
      },
    },
    include: {
      project: { select: { name: true, runPrefix: true } },
      creator: { select: runCreatorSelect },
      logs: {
        select: { logName: true, logType: true, logGroup: true },
        take: 1000,
      },
    },
    orderBy: { id: "asc" },
    take: 2,
  });

  if (runs.length === 0) {
    return c.json({ error: "Run not found" }, 404);
  }

  if (runs.length > 1) {
    const projectNames = runs.map((r) => r.project.name).join(", ");
    return c.json({
      error: `Display ID '${displayId}' is ambiguous across multiple projects (e.g. ${projectNames}). Specify projectName to disambiguate.`,
    }, 409);
  }

  const run = runs[0];

  const computedDisplayId = run.number != null && run.project.runPrefix
    ? `${run.project.runPrefix}-${run.number}`
    : null;

  return c.json({
    id: Number(run.id),
    name: run.name,
    number: run.number,
    displayId: computedDisplayId,
    status: run.status,
    tags: run.tags,
    config: run.config,
    systemMetadata: run.systemMetadata,
    loggerSettings: run.loggerSettings,
    statusMetadata: run.statusMetadata,
    createdAt: run.createdAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
    statusUpdated: run.statusUpdated?.toISOString() ?? null,
    projectName: run.project.name,
    externalId: run.externalId,
    creator: { name: run.creator.name, email: run.creator.email },
    logNames: run.logs.map((log) => ({
      logName: log.logName,
      logType: log.logType,
      logGroup: log.logGroup,
    })),
  }, 200);
});

// ============= Query Logs =============
const queryLogsRoute = createRoute({
  method: "get",
  path: "/logs",
  tags: ["Runs"],
  summary: "Query console logs from a run",
  description: "Returns console logs (stdout/stderr) from ClickHouse. Supports filtering by log type and pagination.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      runId: z.coerce.number().openapi({ description: "Numeric run ID" }),
      projectName: z.string().openapi({ description: "Project name" }),
      logType: z.enum(["INFO", "ERROR", "WARNING", "DEBUG", "PRINT"]).optional().openapi({ description: "Filter by log type" }),
      limit: z.coerce.number().min(1).max(10000).default(1000).openapi({ description: "Maximum lines to return" }),
      offset: z.coerce.number().min(0).default(0).openapi({ description: "Number of lines to skip" }),
    }),
  },
  responses: {
    200: {
      description: "Console logs",
      content: {
        "application/json": {
          schema: z.object({
            logs: z.array(z.object({
              time: z.string(),
              logType: z.string(),
              lineNumber: z.number(),
              message: z.string(),
              step: z.number().nullable(),
            })),
            total: z.number(),
          }).openapi("QueryLogsResponse"),
        },
      },
    },
  },
});

router.use(queryLogsRoute.path, withApiKey);
router.openapi(queryLogsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, projectName, logType, limit, offset } = c.req.valid("query");

  const result = await queryRunLogs(clickhouse, {
    organizationId: apiKey.organization.id,
    projectName,
    runId,
    logType,
    limit,
    offset,
  });

  return c.json({
    logs: result.logs,
    total: result.total,
  }, 200);
});

// ============= Query Metrics =============
const queryMetricsRoute = createRoute({
  method: "get",
  path: "/metrics",
  tags: ["Runs"],
  summary: "Query metrics from a run",
  description: "Returns time-series metrics from ClickHouse. Supports filtering by metric name, group, and step range. Uses reservoir sampling to limit data points.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      runId: z.coerce.number().openapi({ description: "Numeric run ID" }),
      projectName: z.string().openapi({ description: "Project name" }),
      logName: z.string().optional().openapi({ description: "Filter by metric name (e.g., train/loss)" }),
      logGroup: z.string().optional().openapi({ description: "Filter by metric group (e.g., train)" }),
      limit: z.coerce.number().min(1).max(10000).default(2000).openapi({ description: "Maximum data points to return" }),
      stepMin: z.coerce.number().int().min(0).optional().openapi({ description: "Minimum step number (inclusive). Use with stepMax to query a specific range of steps." }),
      stepMax: z.coerce.number().int().min(0).optional().openapi({ description: "Maximum step number (inclusive). Use with stepMin to query a specific range of steps." }),
    }),
  },
  responses: {
    200: {
      description: "Metrics data",
      content: {
        "application/json": {
          schema: z.object({
            metrics: z.array(z.object({
              logName: z.string(),
              logGroup: z.string(),
              time: z.string(),
              step: z.number(),
              value: z.number(),
            })),
          }).openapi("QueryMetricsResponse"),
        },
      },
    },
  },
});

router.use(queryMetricsRoute.path, withApiKey);
router.openapi(queryMetricsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, projectName, logName, logGroup, limit, stepMin, stepMax } = c.req.valid("query");

  const metrics = await queryRunMetrics(clickhouse, {
    organizationId: apiKey.organization.id,
    projectName,
    runId,
    logName,
    logGroup,
    limit,
    stepMin,
    stepMax,
  });

  return c.json({ metrics }, 200);
});

// ============= Query Raw Metrics =============
// Reads directly from `mlop_metrics` (no FINAL, no dedup MV). Surfaces
// every write — including duplicates at the same (run, metric, step)
// from resumed runs / re-logs / manual corrections — with the row's
// original `time`. Intended for SDK/CLI audit + cleanup workflows;
// MCP/Claude analysis paths read the deduped tables instead.
const RAW_METRICS_MAX_LIMIT = 50_000;
const queryRawMetricsRoute = createRoute({
  method: "get",
  path: "/metrics/raw",
  tags: ["Runs"],
  summary: "Query raw (un-deduped) metric writes from a run",
  description: "Returns every row written to ClickHouse for the given (run, metric), including duplicates from resumes/re-logs, with the original write `time`. Reads from the un-deduped `mlop_metrics` table — no FINAL, no reservoir sampling. Each row carries a `nonFiniteFlags` bitmask (bit0=NaN, bit1=+Inf, bit2=-Inf); when a flag is set, `value` is `0` and the flag is the source of truth. Use `/metrics` for analysis or chart rendering — this endpoint is for audit and cleanup.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      runId: z.coerce.number().openapi({ description: "Numeric run ID" }),
      projectName: z.string().openapi({ description: "Project name" }),
      logName: z.string().openapi({ description: "Metric name (e.g., train/loss). Required — scoping every raw scan to a single metric keeps payloads bounded." }),
      stepMin: z.coerce.number().int().min(0).optional().openapi({ description: "Minimum step number (inclusive)." }),
      stepMax: z.coerce.number().int().min(0).optional().openapi({ description: "Maximum step number (inclusive)." }),
      limit: z.coerce.number().int().min(1).max(RAW_METRICS_MAX_LIMIT).default(RAW_METRICS_MAX_LIMIT).openapi({ description: `Maximum rows to return (default and max: ${RAW_METRICS_MAX_LIMIT}). Page by narrowing stepMin/stepMax when more is needed.` }),
    }),
  },
  responses: {
    200: {
      description: "Raw metric rows",
      content: {
        "application/json": {
          schema: z.object({
            rows: z.array(z.object({
              logGroup: z.string(),
              step: z.number(),
              time: z.string().openapi({ description: "Server-side write timestamp (ClickHouse DateTime64(3))." }),
              value: z.number(),
              nonFiniteFlags: z.number().openapi({ description: "Bitmask: bit0=NaN, bit1=+Inf, bit2=-Inf. When non-zero, `value` is 0 and the flag is the source of truth." }),
            })),
            truncated: z.boolean().openapi({ description: "True when the row count hit `limit` and more rows likely exist — narrow stepMin/stepMax to page." }),
          }).openapi("QueryRawMetricsResponse"),
        },
      },
    },
  },
});

router.use(queryRawMetricsRoute.path, withApiKey);
router.openapi(queryRawMetricsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, projectName, logName, stepMin, stepMax, limit } = c.req.valid("query");

  const queryParams: Record<string, unknown> = {
    tenantId: apiKey.organization.id,
    projectName,
    runId,
    logName,
    limit,
  };

  let whereClause = `
    tenantId = {tenantId: String}
    AND projectName = {projectName: String}
    AND runId = {runId: UInt64}
    AND logName = {logName: String}
  `;
  if (stepMin !== undefined) {
    whereClause += ` AND step >= {stepMin: UInt64}`;
    queryParams.stepMin = stepMin;
  }
  if (stepMax !== undefined) {
    whereClause += ` AND step <= {stepMax: UInt64}`;
    queryParams.stepMax = stepMax;
  }

  // Per-row nonFiniteFlags bitmask. ClickHouse JSON serializes NaN/Inf
  // as null, so the flag is the only reliable signal of non-finiteness.
  const query = `
    SELECT
      logGroup,
      step,
      time,
      value,
      toUInt8(
        if(isNaN(value), 1, 0)
        + if(isInfinite(value) AND value > 0, 2, 0)
        + if(isInfinite(value) AND value < 0, 4, 0)
      ) AS nonFiniteFlags
    FROM mlop_metrics
    WHERE ${whereClause}
    ORDER BY step ASC, time ASC
    LIMIT {limit: UInt32}
  `;

  const result = await clickhouse.query(query, queryParams);
  const rawRows = (await result.json()) as Array<{
    logGroup: string;
    step: string;
    time: string;
    value: number | null;
    nonFiniteFlags: number;
  }>;

  const rows = rawRows.map((r) => ({
    logGroup: r.logGroup,
    step: Number(r.step),
    time: r.time,
    value: r.value ?? 0,
    nonFiniteFlags: Number(r.nonFiniteFlags) || 0,
  }));

  return c.json({ rows, truncated: rows.length === limit }, 200);
});

// ============= Get Files =============
const getFilesRoute = createRoute({
  method: "get",
  path: "/files",
  tags: ["Runs"],
  summary: "Get files and artifacts from a run",
  description: "Returns file metadata with presigned URLs for downloading. URLs are valid for 5 days.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      runId: z.coerce.number().openapi({ description: "Numeric run ID" }),
      projectName: z.string().openapi({ description: "Project name" }),
      logName: z.string().optional().openapi({ description: "Filter by log name" }),
      logGroup: z.string().optional().openapi({ description: "Filter by log group" }),
    }),
  },
  responses: {
    200: {
      description: "Files with presigned URLs",
      content: {
        "application/json": {
          schema: z.object({
            files: z.array(z.object({
              fileName: z.string(),
              fileType: z.string(),
              fileSize: z.number(),
              logName: z.string(),
              logGroup: z.string(),
              time: z.string(),
              step: z.number(),
              url: z.string(),
              caption: z.string().nullable(),
            })),
          }).openapi("GetFilesResponse"),
        },
      },
    },
  },
});

router.use(getFilesRoute.path, withApiKey);
router.openapi(getFilesRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { runId, projectName, logName, logGroup } = c.req.valid("query");

  const files = await queryRunFiles(clickhouse, {
    organizationId: apiKey.organization.id,
    projectName,
    runId,
    logName,
    logGroup,
  });

  return c.json({ files }, 200);
});

// ============= List Projects =============
const listProjectsRoute = createRoute({
  method: "get",
  path: "/projects",
  tags: ["Projects"],
  summary: "List all projects",
  description: "Returns all projects in the organization associated with the API key.",
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: "List of projects",
      content: {
        "application/json": {
          schema: z.object({
            projects: z.array(z.object({
              id: z.number(),
              name: z.string(),
              createdAt: z.string(),
              updatedAt: z.string(),
              runCount: z.number(),
            })),
          }).openapi("ListProjectsResponse"),
        },
      },
    },
  },
});

router.use(listProjectsRoute.path, withApiKey);
router.openapi(listProjectsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const prisma = c.get("prisma");

  const projects = await queryAllProjects(prisma, apiKey.organization.id);

  return c.json({
    projects: projects.map((p) => ({
      id: p.id,
      name: p.name,
      createdAt: p.createdAt.toISOString(),
      updatedAt: p.updatedAt.toISOString(),
      runCount: p.runCount,
    })),
  }, 200);
});

// ============= Get Run Statistics =============
const getStatisticsRoute = createRoute({
  method: "get",
  path: "/statistics",
  tags: ["Runs"],
  summary: "Get statistics for a run's metrics",
  description: "Returns per-metric aggregates (count, min, max, mean, stddev, last) read from the pre-computed summaries table. Raw, no editorializing — interpretation is the caller's job.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      runId: z.coerce.number().openapi({ description: "Numeric run ID" }),
      projectName: z.string().openapi({ description: "Project name" }),
      logName: z.string().optional().openapi({ description: "Filter by specific metric name (e.g., train/loss)" }),
      logGroup: z.string().optional().openapi({ description: "Filter by metric group (e.g., train)" }),
    }),
  },
  responses: {
    200: {
      description: "Statistics for metrics",
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number(),
            runName: z.string(),
            projectName: z.string(),
            url: z.string().openapi({ description: "URL to view this run in the UI" }),
            metrics: z.array(z.object({
              logName: z.string(),
              logGroup: z.string(),
              count: z.number(),
              min: z.number(),
              max: z.number(),
              mean: z.number(),
              stddev: z.number(),
              last: z.object({ step: z.number(), value: z.number() }),
            })),
          }).openapi("GetStatisticsResponse"),
        },
      },
    },
    404: {
      description: "Run not found",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(getStatisticsRoute.path, withApiKey);
router.openapi(getStatisticsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const prisma = c.get("prisma");
  const { runId, projectName, logName, logGroup } = c.req.valid("query");

  // Get run info
  const run = await prisma.runs.findFirst({
    where: {
      id: runId,
      organizationId: apiKey.organization.id,
      project: { name: projectName },
    },
    select: { id: true, name: true },
  });

  if (!run) {
    return c.json({ error: "Run not found" }, 404);
  }

  // Aggregate stats come from the pre-computed summaries (dedup-correct,
  // far cheaper than scanning raw points). Variance is derived from
  // sum_sq/count/sum the same way mlop_metric_summaries_v2 callers do.
  // Summaries don't store logGroup, so the filter is pushed into the
  // query as a string expression on logName — equivalent to
  // getLogGroupName — to keep filtering in front of LIMIT 100.
  const summariesParams: Record<string, unknown> = {
    tenantId: apiKey.organization.id,
    projectName,
    runId,
  };
  let summariesFilter = `
    tenantId = {tenantId: String}
    AND projectName = {projectName: String}
    AND runId = {runId: UInt64}
  `;
  if (logName) {
    summariesFilter += ` AND logName = {logName: String}`;
    summariesParams.logName = logName;
  }
  // `!== undefined` (not truthiness) so `?logGroup=` filters top-level
  // metrics (those with no `/`, whose group is the empty string).
  if (logGroup !== undefined) {
    summariesFilter += ` AND arrayStringConcat(arraySlice(splitByChar('/', logName), 1, -1), '/') = {logGroup: String}`;
    summariesParams.logGroup = logGroup;
  }

  const summariesQuery = `
    SELECT
      logName,
      sum(count_value) AS count,
      min(min_value) AS min_val,
      max(max_value) AS max_val,
      sum(sum_value) / sum(count_value) AS mean_val,
      sqrt(greatest(
        (sum(sum_sq_value) / sum(count_value))
          - pow(sum(sum_value) / sum(count_value), 2),
        0
      )) AS stddev_val,
      argMaxMerge(last_value) AS last_value,
      max(max_step) AS last_step
    FROM mlop_metric_summaries_v2 FINAL
    WHERE ${summariesFilter}
    GROUP BY logName
    ORDER BY logName
    LIMIT 100
  `;

  const summariesResult = await clickhouse.query(summariesQuery, summariesParams);
  const summariesData = (await summariesResult.json()) as Array<{
    logName: string;
    count: string;
    min_val: number;
    max_val: number;
    mean_val: number;
    stddev_val: number;
    last_value: number;
    last_step: string;
  }>;

  const metrics = summariesData.map((stat) => ({
    logName: stat.logName,
    logGroup: getLogGroupName(stat.logName) ?? "",
    count: Number(stat.count),
    min: stat.min_val,
    max: stat.max_val,
    mean: stat.mean_val,
    stddev: stat.stddev_val,
    last: { step: Number(stat.last_step), value: stat.last_value },
  }));

  const runUrl = `${env.BETTER_AUTH_URL}/o/${apiKey.organization.slug}/projects/${encodeURIComponent(projectName)}/${sqidEncode(runId)}`;

  return c.json({
    runId,
    runName: run.name,
    projectName,
    url: runUrl,
    metrics,
  }, 200);
});

// ============= Compare Runs =============
const compareRunsRoute = createRoute({
  method: "get",
  path: "/compare",
  tags: ["Runs"],
  summary: "Compare metrics across multiple runs",
  description: "Returns per-run aggregates (count, min, max, mean, final) for a single metric across multiple runs, read from the pre-computed summaries table. Raw, no editorializing — interpretation is the caller's job.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      runIds: z.string().openapi({ description: "Comma-separated list of run IDs to compare (e.g., '1,2,5')" }),
      projectName: z.string().openapi({ description: "Project name" }),
      logName: z.string().openapi({ description: "Metric name to compare (e.g., 'train/loss')" }),
    }),
  },
  responses: {
    200: {
      description: "Comparison results",
      content: {
        "application/json": {
          schema: z.object({
            projectName: z.string(),
            logName: z.string(),
            comparisonUrl: z.string().openapi({ description: "URL to compare these runs in the UI" }),
            runs: z.array(z.object({
              runId: z.number(),
              runName: z.string(),
              url: z.string().openapi({ description: "URL to view this run" }),
              status: z.string(),
              config: z.any().nullable(),
              stats: z.object({
                count: z.number(),
                min: z.number(),
                max: z.number(),
                mean: z.number(),
                final: z.number().openapi({ description: "Final value (at last step)" }),
              }).nullable(),
            })),
          }).openapi("CompareRunsResponse"),
        },
      },
    },
    400: {
      description: "Invalid request",
      content: { "application/json": { schema: ErrorSchema } },
    },
  },
});

router.use(compareRunsRoute.path, withApiKey);
router.openapi(compareRunsRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const prisma = c.get("prisma");
  const { runIds: runIdsStr, projectName, logName } = c.req.valid("query");

  const MAX_COMPARE_RUNS = 100;
  const runIds = runIdsStr.split(",").map((id) => Number(id.trim())).filter((id) => !isNaN(id));

  if (runIds.length === 0) {
    return c.json({ error: "No valid run IDs provided" }, 400);
  }

  if (runIds.length > MAX_COMPARE_RUNS) {
    return c.json({ error: `Too many runs to compare. Maximum is ${MAX_COMPARE_RUNS}, got ${runIds.length}` }, 400);
  }

  // Get run info
  const runs = await prisma.runs.findMany({
    where: {
      id: { in: runIds },
      organizationId: apiKey.organization.id,
      project: { name: projectName },
    },
    select: { id: true, name: true, status: true, config: true },
  });

  // Aggregate stats come from the pre-computed summaries (one row per
  // run/metric, dedup-correct). Batched into a single query for all
  // runs instead of N round-trips.
  const runIdNumbers = runs.map((r) => Number(r.id));

  const summariesByRunId = new Map<
    number,
    {
      count: number;
      min: number;
      max: number;
      mean: number;
      last: number;
    }
  >();

  if (runIdNumbers.length > 0) {
    const summariesQuery = `
      SELECT
        runId,
        sum(count_value) AS count,
        min(min_value) AS min_val,
        max(max_value) AS max_val,
        sum(sum_value) / sum(count_value) AS mean_val,
        argMaxMerge(last_value) AS last_value
      FROM mlop_metric_summaries_v2 FINAL
      WHERE tenantId = {tenantId: String}
        AND projectName = {projectName: String}
        AND logName = {logName: String}
        AND runId IN ({runIds: Array(UInt64)})
      GROUP BY runId
    `;
    const summariesResult = await clickhouse.query(summariesQuery, {
      tenantId: apiKey.organization.id,
      projectName,
      logName,
      runIds: runIdNumbers,
    });
    const summariesRows = (await summariesResult.json()) as Array<{
      runId: string;
      count: string;
      min_val: number;
      max_val: number;
      mean_val: number;
      last_value: number;
    }>;
    for (const row of summariesRows) {
      summariesByRunId.set(Number(row.runId), {
        count: Number(row.count),
        min: row.min_val,
        max: row.max_val,
        mean: row.mean_val,
        last: row.last_value,
      });
    }
  }

  const runStats = runs.map((run) => {
    const numericId = Number(run.id);
    const stat = summariesByRunId.get(numericId);

    return {
      runId: numericId,
      runName: run.name,
      url: `${env.BETTER_AUTH_URL}/o/${apiKey.organization.slug}/projects/${encodeURIComponent(projectName)}/${sqidEncode(numericId)}`,
      status: run.status,
      config: run.config,
      stats: stat && stat.count > 0
        ? {
            count: stat.count,
            min: stat.min,
            max: stat.max,
            mean: stat.mean,
            final: stat.last,
          }
        : null,
    };
  });

  const runIdsParam = runIds.join(",");
  const comparisonUrl = `${env.BETTER_AUTH_URL}/o/${apiKey.organization.slug}/projects/${encodeURIComponent(projectName)}?runs=${runIdsParam}`;

  return c.json({
    projectName,
    logName,
    comparisonUrl,
    runs: runStats,
  }, 200);
});

// ============= List Metric Names =============
const listMetricNamesRoute = createRoute({
  method: "get",
  path: "/metric-names",
  tags: ["Runs"],
  summary: "List distinct metric names in a project",
  description: "Returns distinct metric names from the pre-computed metric summaries table. Useful for discovering available metrics before querying leaderboard or statistics. Optionally filter by a search substring or specific run IDs.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      projectName: z.string().openapi({ description: "Project name" }),
      search: z.string().optional().openapi({ description: "Substring search to filter metric names (e.g., 'loss')" }),
      runIds: z.string().optional().openapi({ description: "Comma-separated run IDs to scope the search (e.g., '1,2,5')" }),
      limit: z.coerce.number().optional().default(500).openapi({ description: "Maximum number of metric names to return (default: 500)" }),
    }),
  },
  responses: {
    200: {
      description: "List of distinct metric names",
      content: {
        "application/json": {
          schema: z.object({
            projectName: z.string(),
            metricNames: z.array(z.string()),
          }).openapi("ListMetricNamesResponse"),
        },
      },
    },
  },
});

router.use(listMetricNamesRoute.path, withApiKey);
router.openapi(listMetricNamesRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const { projectName, search, runIds: runIdsStr, limit } = c.req.valid("query");

  let runIds: number[] | undefined;
  if (runIdsStr) {
    runIds = runIdsStr.split(",").map((id) => Number(id.trim())).filter((id) => !isNaN(id));
    if (runIds.length === 0) {
      runIds = undefined;
    }
  }

  const { metricNames } = await queryDistinctMetrics(clickhouse, {
    organizationId: apiKey.organization.id,
    projectName,
    search: search || undefined,
    limit: Math.min(limit, 500),
    runIds,
  });

  return c.json({
    projectName,
    metricNames,
  }, 200);
});

// ============= Leaderboard =============
const VALID_AGGREGATIONS = ["MIN", "MAX", "AVG", "LAST", "VARIANCE"] as const;

const leaderboardRoute = createRoute({
  method: "get",
  path: "/leaderboard",
  tags: ["Runs"],
  summary: "Rank runs by a metric",
  description: "Returns runs ranked by a metric aggregation (MIN, MAX, AVG, LAST, VARIANCE) using pre-computed metric summaries. Much faster than comparing individual runs. Useful for finding the best runs in a project by loss, accuracy, or any other metric.",
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      projectName: z.string().openapi({ description: "Project name" }),
      logName: z.string().openapi({ description: "Metric name to rank by (e.g., 'train/loss', 'eval/accuracy')" }),
      aggregation: z.enum(VALID_AGGREGATIONS).default("LAST").openapi({ description: "Aggregation type: MIN, MAX, AVG, LAST, VARIANCE (default: LAST)" }),
      direction: z.enum(["ASC", "DESC"]).default("ASC").openapi({ description: "Sort direction: ASC (lowest first) or DESC (highest first). Default: ASC" }),
      limit: z.coerce.number().optional().default(20).openapi({ description: "Number of runs to return (default: 20, max: 100)" }),
      offset: z.coerce.number().optional().default(0).openapi({ description: "Offset for pagination (default: 0)" }),
    }),
  },
  responses: {
    200: {
      description: "Ranked list of runs with metric values",
      content: {
        "application/json": {
          schema: z.object({
            projectName: z.string(),
            logName: z.string(),
            aggregation: z.string(),
            direction: z.string(),
            runs: z.array(z.object({
              rank: z.number().openapi({ description: "1-based rank position" }),
              runId: z.number(),
              runName: z.string(),
              status: z.string(),
              url: z.string().openapi({ description: "URL to view this run in the UI" }),
              value: z.number().openapi({ description: "The aggregated metric value used for ranking" }),
              config: z.any().nullable(),
              tags: z.array(z.string()),
              createdAt: z.string(),
            })),
            total: z.number().openapi({ description: "Total number of runs that have this metric" }),
          }).openapi("LeaderboardResponse"),
        },
      },
    },
  },
});

router.use(leaderboardRoute.path, withApiKey);
router.openapi(leaderboardRoute, async (c) => {
  const apiKey = c.get("apiKey");
  const prisma = c.get("prisma");
  const { projectName, logName, aggregation, direction, limit: rawLimit, offset } = c.req.valid("query");

  const limit = Math.min(rawLimit, 100);

  // Fetch candidate run IDs from PostgreSQL first to ensure consistency
  // between PG and ClickHouse (runs may be deleted from PG but still exist in CH)
  const projectRuns = await prisma.runs.findMany({
    where: {
      organizationId: apiKey.organization.id,
      project: { name: projectName },
    },
    select: { id: true },
  });
  const candidateRunIds = projectRuns.map((r) => Number(r.id));

  if (candidateRunIds.length === 0) {
    return c.json({
      projectName,
      logName,
      aggregation,
      direction,
      runs: [],
      total: 0,
    }, 200);
  }

  // Get total count of runs with this metric (for pagination), scoped to valid PG runs
  const countQuery = `
    SELECT count(DISTINCT runId) as total
    FROM mlop_metric_summaries_v2 FINAL
    WHERE tenantId = {tenantId: String}
      AND projectName = {projectName: String}
      AND logName = {logName: String}
      AND runId IN ({candidateRunIds: Array(UInt64)})
  `;
  const countResult = await clickhouse.query(countQuery, {
    tenantId: apiKey.organization.id,
    projectName,
    logName,
    candidateRunIds,
  });
  const countData = (await countResult.json()) as Array<{ total: string }>;
  const total = Number(countData[0]?.total || 0);

  if (total === 0) {
    return c.json({
      projectName,
      logName,
      aggregation,
      direction,
      runs: [],
      total: 0,
    }, 200);
  }

  // Query ClickHouse for sorted run IDs using pre-computed summaries, scoped to valid PG runs
  const sortedRuns = await queryMetricSortedRunIds(clickhouse, {
    organizationId: apiKey.organization.id,
    projectName,
    sortLogName: logName,
    sortAggregation: aggregation as MetricAggregation,
    sortDirection: direction,
    limit,
    offset,
    candidateRunIds,
  });

  if (sortedRuns.length === 0) {
    return c.json({
      projectName,
      logName,
      aggregation,
      direction,
      runs: [],
      total,
    }, 200);
  }

  // Fetch run metadata from PostgreSQL
  const runIds = sortedRuns.map((r) => r.runId);
  const runs = await prisma.runs.findMany({
    // eslint-disable-next-line @mlop/require-org-scope -- runIds come from the tenant-scoped ClickHouse summaries query above
    where: {
      id: { in: runIds },
    },
    select: {
      id: true,
      name: true,
      status: true,
      config: true,
      tags: true,
      createdAt: true,
    },
  });

  // Build a map for quick lookup
  const runMap = new Map(runs.map((r) => [Number(r.id), r]));

  // Combine and preserve ClickHouse sort order
  const rankedRuns = sortedRuns
    .map((sr, idx) => {
      const run = runMap.get(sr.runId);
      if (!run) return null;
      return {
        rank: offset + idx + 1,
        runId: Number(run.id),
        runName: run.name,
        status: run.status,
        url: `${env.BETTER_AUTH_URL}/o/${apiKey.organization.slug}/projects/${encodeURIComponent(projectName)}/${sqidEncode(Number(run.id))}`,
        value: sr.sortValue,
        config: run.config,
        tags: run.tags,
        createdAt: run.createdAt.toISOString(),
      };
    })
    .filter((r) => r !== null);

  return c.json({
    projectName,
    logName,
    aggregation,
    direction,
    runs: rankedRuns,
    total,
  }, 200);
});

// ============= Get Run by ID (SQID Decode) =============
// NOTE: This catch-all route MUST be registered last to avoid intercepting
// other routes like /metrics, /projects, /logs, etc.
const getRunRoute = createRoute({
  method: "get",
  path: "/{runId}",
  tags: ["Runs"],
  summary: "Get run by ID",
  description: "Decodes a SQID-encoded run ID and returns the numeric ID.",
  request: {
    params: z.object({
      runId: z.string().openapi({ description: "SQID-encoded run ID" }),
    }),
  },
  responses: {
    200: {
      description: "Run ID decoded successfully",
      content: {
        "application/json": {
          schema: z.object({
            runId: z.number().openapi({ description: "Numeric run ID" }),
          }),
        },
      },
    },
  },
});

router.openapi(getRunRoute, async (c) => {
  const { runId } = c.req.valid("param");
  const decodedRunId = sqidDecode(runId);
  return c.json({ runId: decodedRunId }, 200);
});

export default router;
