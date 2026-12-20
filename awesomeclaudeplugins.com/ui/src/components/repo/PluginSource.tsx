import type { PluginSource as PluginSourceType } from '../../app/types/plugin.type.ts'
import { getPluginSourceLink } from '../../lib/pluginComponentUrl.ts'

interface PluginSourceProps {
  source?: string | PluginSourceType
  repoPath: string
  defaultBranch?: string
}

export function PluginSource({ source, repoPath, defaultBranch }: PluginSourceProps) {
  const link = getPluginSourceLink(source, repoPath, defaultBranch)
  if (!link) return null

  return (
    <div>
      <dt className="mb-0.5 text-sm font-medium">Source</dt>
      <dd className="text-muted-foreground text-sm break-all">
        <a
          aria-label={link.ariaLabel}
          className="hover:text-primary group-hover:text-primary underline-offset-4 transition-colors hover:underline"
          href={link.href}
          rel="noopener noreferrer"
          target="_blank"
        >
          {link.displayText}
        </a>
      </dd>
    </div>
  )
}
