// ── Jobs Module ──
// Async capability job persistence and queue envelope types.

export { createDeferredJobDispatchService } from './deferred-job-dispatch-service.js';
export type { DispatchJobOptions } from './dispatch.js';
export { dispatchQueuedJob } from './dispatch.js';
export type {
  CreateJobDispatchServiceOptions,
  JobDispatchService,
} from './job-dispatch-service.js';
export { createJobDispatchService } from './job-dispatch-service.js';
export type { PublishPendingJobsOptions } from './pending-dispatch.js';
export { persistJobIntent, publishPendingJobs } from './pending-dispatch.js';
export { registerJobStatusRoute } from './routes.js';
export {
  JobExecutionSource,
  JobExecutionStatus,
  jobExecutionsTable,
} from './schema.js';
export type { CreateJobExecutionInput, JobClaimFence, JobService } from './service.js';
export { createJobService } from './service.js';
export type { JobExecutionRecord, JobQueuePayload } from './types.js';
export { jobEventType } from './types.js';
