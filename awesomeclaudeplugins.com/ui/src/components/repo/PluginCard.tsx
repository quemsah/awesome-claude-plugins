import type { Plugin } from '../../app/types/plugin.type.ts'
import type { GitHubRepository } from '../../schemas/github.schema.ts'
import { Card, CardContent } from '../ui/card.tsx'
import { InstallCommand } from './InstallCommand.tsx'
import { PluginAuthor } from './PluginAuthor.tsx'
import { PluginDescription } from './PluginDescription.tsx'
import { PluginHeader } from './PluginHeader.tsx'
import { PluginId } from './PluginId.tsx'
import { PluginKeywords } from './PluginKeywords.tsx'
import { PluginList } from './PluginList.tsx'
import { PluginSource } from './PluginSource.tsx'
import { StandalonePluginLoad } from './StandalonePluginLoad.tsx'

type PluginCardProps = {
  marketplaceName?: string
  plugin: Plugin
  repoPath: string
  repo?: GitHubRepository | null
  manifestKind?: 'marketplace' | 'standalone-plugin'
}

export function PluginCard({ marketplaceName, plugin, repoPath, repo, manifestKind }: PluginCardProps) {
  const [ownerFromPath, repoFromPath] = repoPath.split('/')
  const owner = repo?.owner?.login ?? ownerFromPath
  const repoName = repo?.name ?? repoFromPath

  return (
    <Card className="group hover:border-primary/30 hover:from-muted hover:to-background w-full transition-all duration-300 hover:bg-linear-to-tl">
      <PluginHeader category={plugin.category} name={plugin.name} version={plugin.version} />
      {owner && repoName ? (
        manifestKind === 'standalone-plugin' ? (
          <StandalonePluginLoad owner={owner} repoName={repoName} />
        ) : plugin.name ? (
          <InstallCommand
            marketplaceName={marketplaceName}
            owner={owner}
            pluginId={plugin.id}
            pluginName={plugin.name}
            repoName={repoName}
            repoPath={repoPath}
          />
        ) : null
      ) : null}
      <CardContent className="pt-1">
        <dl className="space-y-2">
          <PluginDescription description={plugin.description} />
          <PluginSource defaultBranch={repo?.default_branch} repoPath={repoPath} source={plugin.source} />
          <PluginAuthor author={plugin.author} />
          <PluginId id={plugin.id} />
          <PluginKeywords keywords={plugin.keywords} />
          <PluginList
            defaultBranch={repo?.default_branch}
            items={plugin.commands}
            repoPath={repoPath}
            source={plugin.source}
            title="Commands"
          />
          <PluginList
            defaultBranch={repo?.default_branch}
            items={plugin.agents}
            repoPath={repoPath}
            source={plugin.source}
            title="Agents"
          />
          <PluginList
            defaultBranch={repo?.default_branch}
            items={plugin.mcpServers}
            repoPath={repoPath}
            source={plugin.source}
            title="MCP Servers"
          />
        </dl>
      </CardContent>
    </Card>
  )
}
