export type SkillDiscoveryLimits = {
  maxSearchRequests: number
  maxManifests: number
  maxTextBytes: number
  timeoutMs: number
}

export const SKILL_DISCOVERY_DEFAULTS: Readonly<SkillDiscoveryLimits> = {
  maxSearchRequests: 40,
  maxManifests: 100,
  maxTextBytes: 50 * 1024 * 1024,
  timeoutMs: 120_000,
}
