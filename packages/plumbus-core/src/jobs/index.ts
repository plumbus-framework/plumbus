// ── Jobs Module ──
// Async capability job persistence and queue envelope types.

export { dispatchQueuedJob } from './dispatch.js';
export type { DispatchJobOptions } from './dispatch.js';
export { createJobDispatchService } from './job-dispatch-service.js';
export type {
  CreateJobDispatchServiceOptions,
  JobDispatchService,
} from './job-dispatch-service.js';
export { createDeferredJobDispatchService } from './deferred-job-dispatch-service.js';
export { createJobService } from './service.js';
export type { CreateJobExecutionInput, JobClaimFence, JobService } from './service.js';
export {
  jobExecutionsTable,
  JobExecutionSource,
  JobExecutionStatus,
} from './schema.js';
export { jobEventType } from './types.js';
export type { JobExecutionRecord, JobQueuePayload } from './types.js';
export { registerJobStatusRoute } from './routes.js';

export { publishPendingJobs, persistJobIntent } from './pending-dispatch.js';
export type { PublishPendingJobsOptions } from './pending-dispatch.js';
