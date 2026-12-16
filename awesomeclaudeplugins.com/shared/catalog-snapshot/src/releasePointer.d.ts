import type { SnapshotManifest } from './index.d.ts'

type SnapshotIdentity = Pick<SnapshotManifest, 'snapshotId' | 'catalogFingerprint' | 'artifactSha256'>
type SnapshotCounts = Pick<SnapshotManifest, 'recordCount' | 'canonicalCount' | 'pluginsCount' | 'statsCount'>

type ComparablePointer = SnapshotIdentity & SnapshotCounts
type ExpectedPointer = SnapshotIdentity & (SnapshotCounts | Partial<Record<keyof SnapshotCounts, never>>)
type SnapshotFields = ComparablePointer & Pick<SnapshotManifest, 'schemaVersion' | 'generatorVersion' | 'createdAt'>

type ReleaseLocation = {
  artifactUrl?: string
  releaseId?: number
  assetId?: number
  byteSize?: number
  sourceProvenance?: string
}

export type CatalogReleasePointer = SnapshotFields & ReleaseLocation

export function createReleasePointer(manifest: SnapshotFields, location?: ReleaseLocation): CatalogReleasePointer

export function findReleasePointerMismatch(
  pointer: Partial<ComparablePointer>,
  expected: ExpectedPointer,
): keyof ComparablePointer | undefined

export function validateReleasePointer(
  pointer: unknown,
  schemaVersion: number,
): ComparablePointer & Pick<CatalogReleasePointer, 'schemaVersion'> & Record<string, unknown>
