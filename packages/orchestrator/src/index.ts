// Orchestrator: watches issues, follows the team's workflow, and starts and stops agent jobs.
// Plain code, no AI. Holds the GitHub App key and the signing key.

export { fillPlaceholders, PlaceholderError } from "./prompt.js";
export { parseRole, RoleFileError } from "./role.js";
export type { AgentRole, PersonRole, Role, Access } from "./role.js";
export { parseWorkflow, checkWorkflow, WorkflowFileError } from "./workflow.js";
export type { Workflow, WorkflowStep, WorkflowResult } from "./workflow.js";
export { buildAgentPrompt } from "./agent-prompt.js";
export type { AgentPromptInput } from "./agent-prompt.js";
export { parseSettings, SettingsFileError } from "./settings.js";
export type { Settings } from "./settings.js";
export { jobCode, checkJobCode } from "./job-code.js";
export { readResultComment } from "./result-comment.js";
export type { ExpectedResult, ResultComment } from "./result-comment.js";
export { signHandoff, readSignedHandoff } from "./handoff-signature.js";
export { writeHandoff, readHandoffState } from "./handoff.js";
export type { HandoffState, HandoffInput } from "./handoff.js";
export { nextState } from "./transition.js";
export type { Transition, TransitionInput } from "./transition.js";
export { assessIssue, NOT_ACCEPTED_PREFIX } from "./assess.js";
export type { IssueComment, AssessContext, AssessAction, Assessment } from "./assess.js";
export { createGitHubClient } from "./github.js";
export type { GitHubClient, Permission, GitHubIssue, GitHubComment, GitHubClientOptions, PullRequestInfo, ChecksResult } from "./github.js";
export { runPass, PAUSED_LABEL, BUILT_IN_RESULTS } from "./pass.js";
export type { PassContext, PassReport } from "./pass.js";
export { loadConfigDir, ConfigDirError } from "./config-dir.js";
export type { ConfigDir } from "./config-dir.js";
export { parseJobTemplate, jobResources, withOwner, JobResourcesError, REQUIRED_PLACEHOLDERS } from "./job-resources.js";
export type { JobTemplate, JobInput, JobResources, KubeObject } from "./job-resources.js";
export { appJwt, installationToken, accessPermissions, revokeToken } from "./app-token.js";
export type { InstallationTokenOptions, TokenPermissions } from "./app-token.js";
export { createKubeClient, KubeError } from "./kube.js";
export type { KubeClient, KubeClientOptions, KubeTransport } from "./kube.js";
export { createJobStarter, agentLimits, FALLBACK_LIMITS } from "./job-starter.js";
export type { JobStarter, JobStarterOptions, EnsureJobInput, RenewTokenInput } from "./job-starter.js";
export { jobName } from "./job-resources.js";
export { createJobControl } from "./job-lifecycle.js";
export type { JobControl, JobControlOptions, JobRef, JobStatus } from "./job-lifecycle.js";
