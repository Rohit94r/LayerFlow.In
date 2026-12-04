import {
  createTaskRequestSchema,
  listTaskEventsResponseSchema,
  listTasksResponseSchema,
  taskDetailResponseSchema,
  taskResponseSchema,
  type CreateTaskRequest,
  type ListTaskEventsResponse,
  type Task,
  type TaskDetailResponse,
  type TaskStatus,
} from "@layerflow/contracts";
import { apiFetch } from "@/lib/api/client";

/** Tasks: web Plan mode → `lf` CLI hand-off (packages/contracts/src/task.ts). */
export const tasksService = {
  create: async (projectId: string, body: CreateTaskRequest): Promise<Task> => {
    const res = await apiFetch(
      `/api/projects/${encodeURIComponent(projectId)}/tasks`,
      { method: "POST", body: createTaskRequestSchema.parse(body) },
      taskResponseSchema,
    );
    return res.task;
  },

  listForProject: async (projectId: string): Promise<Task[]> => {
    const res = await apiFetch(`/api/projects/${encodeURIComponent(projectId)}/tasks`, {}, listTasksResponseSchema);
    return res.tasks;
  },

  /** Recent workspace tasks, optionally only some statuses. */
  recent: async (statuses?: TaskStatus[], limit = 20): Promise<Task[]> => {
    const res = await apiFetch(
      "/api/tasks",
      { query: { ...(statuses?.length ? { status: statuses.join(",") } : {}), limit } },
      listTasksResponseSchema,
    );
    return res.tasks;
  },

  get: (id: string): Promise<TaskDetailResponse> =>
    apiFetch(`/api/tasks/${encodeURIComponent(id)}`, {}, taskDetailResponseSchema),

  events: (id: string, after: number): Promise<ListTaskEventsResponse> =>
    apiFetch(`/api/tasks/${encodeURIComponent(id)}/events`, { query: { after } }, listTaskEventsResponseSchema),

  offer: async (id: string, expectedVersion?: number): Promise<Task> => {
    const res = await apiFetch(
      `/api/tasks/${encodeURIComponent(id)}/offer`,
      { method: "POST", body: expectedVersion ? { expectedVersion } : {} },
      taskResponseSchema,
    );
    return res.task;
  },

  cancel: async (id: string, expectedVersion?: number): Promise<Task> => {
    const res = await apiFetch(
      `/api/tasks/${encodeURIComponent(id)}/cancel`,
      { method: "POST", body: expectedVersion ? { expectedVersion } : {} },
      taskResponseSchema,
    );
    return res.task;
  },
};
