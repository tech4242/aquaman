/**
 * The service name aquaman keeps for its own records in the credential store
 * (the audit anchor). Nothing a caller names may use it: not a reference, not
 * a stored credential, not a link. Close spellings are reserved with it so a
 * look-alike cannot stand in for it.
 */
/** The reserved service as aquaman writes it. Underscores, because some backends split item names on hyphens. */
export const RESERVED_SERVICE = 'aquaman_internal';

/** Under the reserved service: which links to existing vault items a person approved. */
export const LINK_APPROVALS_KEY = 'link_approvals';

/** Under the reserved service: which references a person agreed to have handed out. */
export const REF_APPROVALS_KEY = 'ref_approvals';

/** Under the reserved service: which services from services.yaml a person agreed to have credentials sent for. */
export const SERVICE_APPROVALS_KEY = 'service_approvals';

/** Under the reserved service: the local tokens that stand where a project's keys were. */
export const PROJECT_TOKENS_KEY = 'project_tokens';

/** Under the reserved service: which agent hosts a person cut off from their keys. */
export const AGENT_ACCESS_KEY = 'agent_access';

/** Under the reserved service: which vaults a person added, and which key is in which. */
export const VAULTS_KEY = 'vaults';

export function isReservedService(service: unknown): boolean {
  return typeof service === 'string' && /^aquaman[._-]?internal$/i.test(service);
}
