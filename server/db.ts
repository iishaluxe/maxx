import { and, asc, desc, eq, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { nanoid } from "nanoid";
import {
  agentApprovals,
  agentArtifacts,
  agentCheckpoints,
  agentExecutionEvents,
  agentPlanSteps,
  agentTasks,
  InsertUser,
  users,
  type AgentArtifact,
  type AgentExecutionEvent,
  type AgentPlanStep,
  type AgentTask,
} from "../drizzle/schema";
import { ACTIVE_TASK_STATUSES } from "./agent/policy";
import { ENV } from "./_core/env";

let database: ReturnType<typeof drizzle> | null = null;

export async function getDb() {
  if (!database && process.env.DATABASE_URL) {
    database = drizzle(process.env.DATABASE_URL);
  }
  return database;
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database is not available.");
  return db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert");
  const db = await getDb();
  if (!db) return;

  const values: InsertUser = { openId: user.openId, lastSignedIn: user.lastSignedIn ?? new Date() };
  const updateSet: Record<string, unknown> = { lastSignedIn: values.lastSignedIn };
  for (const field of ["name", "email", "loginMethod"] as const) {
    if (user[field] !== undefined) {
      values[field] = user[field] ?? null;
      updateSet[field] = user[field] ?? null;
    }
  }
  values.role = user.role ?? (user.openId === ENV.ownerOpenId ? "admin" : "user");
  updateSet.role = values.role;
  await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return undefined;
  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result[0];
}

export type NewTaskInput = {
  ownerId: number;
  title: string;
  goal: string;
  executionTarget: "auto" | "cloud_sandbox" | "persistent_workspace" | "local_bridge";
  modelId?: string;
  maxSteps: number;
  maxRuntimeSeconds: number;
  maxTokens: number;
  maxBudgetCents: number;
};

export async function createAgentTask(input: NewTaskInput) {
  const db = await requireDb();
  const id = nanoid();
  await db.insert(agentTasks).values({ id, ...input, status: "draft", currentPhase: "Goal captured" });
  await appendExecutionEvent({
    taskId: id,
    kind: "task.created",
    level: "info",
    title: "Task created",
    content: "The task is stored with budgets and an execution target. Planning can now begin.",
  });
  return getAgentTask(id, input.ownerId);
}

export async function listAgentTasks(ownerId: number) {
  const db = await requireDb();
  return db.select().from(agentTasks).where(eq(agentTasks.ownerId, ownerId)).orderBy(desc(agentTasks.updatedAt)).limit(50);
}

export async function listActiveAgentTasks(ownerId: number) {
  const db = await requireDb();
  return db
    .select()
    .from(agentTasks)
    .where(and(eq(agentTasks.ownerId, ownerId), inArray(agentTasks.status, [...ACTIVE_TASK_STATUSES])))
    .orderBy(desc(agentTasks.updatedAt));
}

export async function getAgentTask(id: string, ownerId: number) {
  const db = await requireDb();
  const rows = await db
    .select()
    .from(agentTasks)
    .where(and(eq(agentTasks.id, id), eq(agentTasks.ownerId, ownerId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function getAgentTaskDetail(id: string, ownerId: number) {
  const db = await requireDb();
  const task = await getAgentTask(id, ownerId);
  if (!task) return null;

  const [plan, events, checkpoints, artifacts, approvals] = await Promise.all([
    db.select().from(agentPlanSteps).where(eq(agentPlanSteps.taskId, id)).orderBy(agentPlanSteps.sequence),
    db.select().from(agentExecutionEvents).where(eq(agentExecutionEvents.taskId, id)).orderBy(desc(agentExecutionEvents.createdAt)).limit(120),
    db.select().from(agentCheckpoints).where(eq(agentCheckpoints.taskId, id)).orderBy(desc(agentCheckpoints.sequence)),
    db.select().from(agentArtifacts).where(eq(agentArtifacts.taskId, id)).orderBy(desc(agentArtifacts.createdAt)),
    db.select().from(agentApprovals).where(eq(agentApprovals.taskId, id)).orderBy(desc(agentApprovals.requestedAt)),
  ]);
  return { task, plan, events, checkpoints, artifacts, approvals };
}

export async function appendExecutionEvent(input: {
  taskId: string;
  kind: string;
  level: "info" | "success" | "warning" | "error" | "policy";
  title: string;
  content: string;
  metadata?: unknown;
}) {
  const db = await requireDb();
  const event: typeof agentExecutionEvents.$inferInsert = {
    id: nanoid(),
    taskId: input.taskId,
    kind: input.kind,
    level: input.level,
    title: input.title,
    content: input.content,
    metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
  };
  await db.insert(agentExecutionEvents).values(event);
}

export async function updateTaskStatus(input: {
  taskId: string;
  ownerId: number;
  status: AgentTask["status"];
  currentPhase: string;
  modelId?: string;
  usedTokens?: number;
}) {
  const db = await requireDb();
  const finished = ["completed", "failed", "cancelled"].includes(input.status);
  const releasingLease = input.status !== "executing";
  await db
    .update(agentTasks)
    .set({
      status: input.status,
      currentPhase: input.currentPhase,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(typeof input.usedTokens === "number" ? { usedTokens: input.usedTokens } : {}),
      ...(input.status === "executing" ? { startedAt: new Date() } : {}),
      ...(releasingLease ? { lockedBy: null, leaseExpiresAt: null, heartbeatAt: null } : {}),
      ...(finished ? { completedAt: new Date() } : {}),
    })
    .where(and(eq(agentTasks.id, input.taskId), eq(agentTasks.ownerId, input.ownerId)));
}

// Atomically claims a task for execution: the status-eligibility check and
// the write happen in one guarded UPDATE, so two concurrent callers (a
// double-click, two open tabs, a client retry racing the original call, or
// two workers polling the queue) can't both proceed. Only the caller whose
// UPDATE actually matched a row -- affectedRows > 0 -- won the claim.
export async function claimTaskForExecution(input: {
  taskId: string;
  ownerId: number;
  eligibleStatuses: AgentTask["status"][];
  workerId?: string;
  leaseMs?: number;
}): Promise<boolean> {
  const db = await requireDb();
  const now = new Date();
  const leaseExpiresAt = input.leaseMs ? new Date(now.getTime() + input.leaseMs) : null;
  const [result] = await db
    .update(agentTasks)
    .set({
      status: "executing",
      currentPhase: "Claimed for execution",
      startedAt: now,
      heartbeatAt: input.workerId ? now : null,
      lockedBy: input.workerId ?? null,
      leaseExpiresAt,
      attemptCount: sql`${agentTasks.attemptCount} + 1`,
    })
    .where(and(
      eq(agentTasks.id, input.taskId),
      eq(agentTasks.ownerId, input.ownerId),
      eq(agentTasks.cancellationRequested, false),
      inArray(agentTasks.status, input.eligibleStatuses),
      or(isNull(agentTasks.leaseExpiresAt), lt(agentTasks.leaseExpiresAt, now)),
    ));
  return result.affectedRows > 0;
}

export async function claimNextRunnableTask(input: {
  workerId: string;
  leaseMs: number;
  maxAttempts: number;
}): Promise<{ taskId: string; ownerId: number } | null> {
  const db = await requireDb();
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + input.leaseMs);

  const candidates = await db
    .select({ id: agentTasks.id, ownerId: agentTasks.ownerId })
    .from(agentTasks)
    .where(
      and(
        eq(agentTasks.cancellationRequested, false),
        inArray(agentTasks.executionTarget, ["auto", "cloud_sandbox"]),
        or(isNull(agentTasks.nextRunAt), lte(agentTasks.nextRunAt, now)),
        lt(agentTasks.attemptCount, input.maxAttempts),
        or(
          and(
            inArray(agentTasks.status, ["queued", "recovering"]),
            or(isNull(agentTasks.leaseExpiresAt), lt(agentTasks.leaseExpiresAt, now)),
          ),
          and(
            eq(agentTasks.status, "executing"),
            lt(agentTasks.leaseExpiresAt, now),
          ),
        ),
      ),
    )
    .orderBy(asc(agentTasks.updatedAt))
    .limit(5);

  for (const candidate of candidates) {
    const [result] = await db
      .update(agentTasks)
      .set({
        status: "executing",
        currentPhase: "Claimed by VM worker",
        startedAt: now,
        lockedBy: input.workerId,
        heartbeatAt: now,
        leaseExpiresAt,
        attemptCount: sql`${agentTasks.attemptCount} + 1`,
      })
      .where(
        and(
          eq(agentTasks.id, candidate.id),
          eq(agentTasks.cancellationRequested, false),
          lt(agentTasks.attemptCount, input.maxAttempts),
          or(
            and(
              inArray(agentTasks.status, ["queued", "recovering"]),
              or(isNull(agentTasks.leaseExpiresAt), lt(agentTasks.leaseExpiresAt, now)),
            ),
            and(
              eq(agentTasks.status, "executing"),
              lt(agentTasks.leaseExpiresAt, now),
            ),
          ),
        ),
      );
    if (result.affectedRows > 0) {
      return { taskId: candidate.id, ownerId: candidate.ownerId };
    }
  }
  return null;
}

export async function renewTaskLease(input: {
  taskId: string;
  workerId: string;
  leaseMs: number;
}): Promise<boolean> {
  const db = await requireDb();
  const now = new Date();
  const leaseExpiresAt = new Date(now.getTime() + input.leaseMs);
  const [result] = await db
    .update(agentTasks)
    .set({ heartbeatAt: now, leaseExpiresAt })
    .where(
      and(
        eq(agentTasks.id, input.taskId),
        eq(agentTasks.lockedBy, input.workerId),
        eq(agentTasks.status, "executing"),
        eq(agentTasks.cancellationRequested, false),
      ),
    );
  return result.affectedRows > 0;
}

export async function releaseTaskLease(input: {
  taskId: string;
  workerId: string;
}): Promise<void> {
  const db = await requireDb();
  await db
    .update(agentTasks)
    .set({ lockedBy: null, leaseExpiresAt: null, heartbeatAt: null })
    .where(and(eq(agentTasks.id, input.taskId), eq(agentTasks.lockedBy, input.workerId)));
}

export async function getTaskWorkspaceRef(taskId: string): Promise<string | null> {
  const db = await requireDb();
  const rows = await db
    .select({ workspaceRef: agentTasks.workspaceRef })
    .from(agentTasks)
    .where(eq(agentTasks.id, taskId))
    .limit(1);
  return rows[0]?.workspaceRef ?? null;
}

export async function setTaskWorkspaceRef(taskId: string, workspaceRef: string | null): Promise<void> {
  const db = await requireDb();
  await db
    .update(agentTasks)
    .set({ workspaceRef })
    .where(eq(agentTasks.id, taskId));
}

export async function clearTaskWorkspaceRef(taskId: string): Promise<void> {
  await setTaskWorkspaceRef(taskId, null);
}

export async function isTaskCancellationRequested(taskId: string): Promise<boolean> {
  const db = await requireDb();
  const rows = await db
    .select({ cancellationRequested: agentTasks.cancellationRequested })
    .from(agentTasks)
    .where(eq(agentTasks.id, taskId))
    .limit(1);
  return rows[0]?.cancellationRequested ?? false;
}

export async function replaceAgentPlan(taskId: string, steps: Omit<AgentPlanStep, "id" | "taskId" | "createdAt" | "updatedAt">[]) {
  const db = await requireDb();
  await db.delete(agentPlanSteps).where(eq(agentPlanSteps.taskId, taskId));
  if (steps.length > 0) {
    await db.insert(agentPlanSteps).values(
      steps.map(step => ({ id: nanoid(), taskId, ...step }))
    );
  }
}

export async function createCheckpoint(input: { taskId: string; sequence: number; summary: string; state: unknown }) {
  const db = await requireDb();
  await db.insert(agentCheckpoints).values({
    id: nanoid(),
    taskId: input.taskId,
    sequence: input.sequence,
    summary: input.summary,
    stateJson: JSON.stringify(input.state),
  });
}

export async function createAgentArtifact(input: Omit<AgentArtifact, "id" | "createdAt">) {
  const db = await requireDb();
  const id = nanoid();
  await db.insert(agentArtifacts).values({ id, ...input });
  return id;
}

export async function requestTaskCancellation(taskId: string, ownerId: number) {
  const db = await requireDb();
  await db
    .update(agentTasks)
    .set({
      cancellationRequested: true,
      status: "cancelled",
      currentPhase: "Cancelled by kill switch",
      completedAt: new Date(),
      lockedBy: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
    })
    .where(and(eq(agentTasks.id, taskId), eq(agentTasks.ownerId, ownerId)));
  await appendExecutionEvent({
    taskId,
    kind: "task.cancelled",
    level: "warning",
    title: "Kill switch activated",
    content: "The control plane has cancelled this task and issued a cancellation signal to eligible execution adapters.",
  });
}

export async function cancelAllActiveTasks(ownerId: number) {
  const active = await listActiveAgentTasks(ownerId);
  await Promise.all(active.map(task => requestTaskCancellation(task.id, ownerId)));
  return active.length;
}

export async function createTaskApproval(input: {
  taskId: string;
  action: string;
  rationale: string;
  risk: "medium" | "high" | "critical";
  context: unknown;
}) {
  const db = await requireDb();
  const id = nanoid();
  await db.insert(agentApprovals).values({
    id,
    taskId: input.taskId,
    action: input.action,
    rationale: input.rationale,
    risk: input.risk,
    contextJson: JSON.stringify(input.context),
  });
  return id;
}

export async function decideTaskApproval(input: { id: string; taskId: string; approved: boolean }) {
  const db = await requireDb();
  await db
    .update(agentApprovals)
    .set({ status: input.approved ? "approved" : "rejected", decidedAt: new Date() })
    .where(and(eq(agentApprovals.id, input.id), eq(agentApprovals.taskId, input.taskId)));
}

export async function hasApprovedApprovalForCapability(input: {
  taskId: string;
  ownerId: number;
  capability: string;
  action: string;
}): Promise<boolean> {
  const db = await requireDb();
  const rows = await db
    .select({
      id: agentApprovals.id,
      action: agentApprovals.action,
      contextJson: agentApprovals.contextJson,
    })
    .from(agentApprovals)
    .innerJoin(agentTasks, eq(agentApprovals.taskId, agentTasks.id))
    .where(
      and(
        eq(agentApprovals.taskId, input.taskId),
        eq(agentTasks.ownerId, input.ownerId),
        eq(agentApprovals.status, "approved"),
      ),
    );

  return rows.some(row => {
    if (row.action !== input.action) return false;
    try {
      const ctx = JSON.parse(row.contextJson) as { capability?: unknown };
      return ctx.capability === input.capability;
    } catch {
      return false;
    }
  });
}

export async function canAccessStorageKey(input: {
  key: string;
  userId: number;
  isAdmin: boolean;
}): Promise<boolean> {
  if (input.isAdmin) return true;
  if (input.key.startsWith(`agent-computer/${input.userId}/`)) return true;

  const db = await requireDb();
  const artifactRows = await db
    .select({ id: agentArtifacts.id })
    .from(agentArtifacts)
    .innerJoin(agentTasks, eq(agentArtifacts.taskId, agentTasks.id))
    .where(and(eq(agentArtifacts.objectKey, input.key), eq(agentTasks.ownerId, input.userId)))
    .limit(1);
  if (artifactRows.length > 0) return true;

  // Task-scoped evidence and packed artifacts are stored under agent-computer/<taskId>/(browser-evidence|artifacts)/.
  const match = input.key.match(/^agent-computer\/([^/]+)\/(?:browser-evidence|artifacts)\//);
  if (match?.[1]) {
    const task = await getAgentTask(match[1], input.userId);
    return Boolean(task);
  }
  return false;
}

export async function listPendingApprovals(ownerId: number) {
  const db = await requireDb();
  const rows = await db
    .select({ approval: agentApprovals })
    .from(agentApprovals)
    .innerJoin(agentTasks, eq(agentApprovals.taskId, agentTasks.id))
    .where(and(eq(agentTasks.ownerId, ownerId), eq(agentApprovals.status, "pending")))
    .orderBy(desc(agentApprovals.requestedAt));
  return rows.map(row => row.approval);
}

export async function updateTaskUsage(input: {
  taskId: string;
  ownerId: number;
  usedSteps: number;
  usedTokens: number;
  usedBudgetCents: number;
}) {
  const db = await requireDb();
  await db
    .update(agentTasks)
    .set({ usedSteps: input.usedSteps, usedTokens: input.usedTokens, usedBudgetCents: input.usedBudgetCents })
    .where(and(eq(agentTasks.id, input.taskId), eq(agentTasks.ownerId, input.ownerId)));
  return getAgentTask(input.taskId, input.ownerId);
}

export async function updatePlanStepStatus(input: {
  id: string;
  taskId: string;
  status: AgentPlanStep["status"];
}) {
  const db = await requireDb();
  await db
    .update(agentPlanSteps)
    .set({ status: input.status })
    .where(and(eq(agentPlanSteps.id, input.id), eq(agentPlanSteps.taskId, input.taskId)));
}
