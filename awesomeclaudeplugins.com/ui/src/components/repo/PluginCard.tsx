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
  const defaultBranch = repo?.default_branch

  return (
    <Card className="group hover:border-primary/30 hover:from-muted hover:to-background w-full transition-all duration-300 hover:bg-linear-to-tl">
      <PluginHeader
        {...(plugin.category === undefined ? {} : { category: plugin.category })}
        {...(plugin.name === undefined ? {} : { name: plugin.name })}
        {...(plugin.version === undefined ? {} : { version: plugin.version })}
      />
      {manifestKind === 'standalone-plugin' ? (
        <StandalonePluginLoad owner={owner} repoName={repoName} />
      ) : plugin.name ? (
        <InstallCommand
          {...(marketplaceName === undefined ? {} : { marketplaceName })}
          owner={owner}
          {...(plugin.id === undefined ? {} : { pluginId: plugin.id })}
          pluginName={plugin.name}
          repoName={repoName}
          repoPath={repoPath}
        />
      ) : null}
      <CardContent className="pt-1">
        <dl className="space-y-2">
          <PluginDescription {...(plugin.description === undefined ? {} : { description: plugin.description })} />
          <PluginSource
            {...(defaultBranch === undefined ? {} : { defaultBranch })}
            repoPath={repoPath}
            {...(plugin.source === undefined ? {} : { source: plugin.source })}
          />
          <PluginAuthor {...(plugin.author === undefined ? {} : { author: plugin.author })} />
          <PluginId {...(plugin.id === undefined ? {} : { id: plugin.id })} />
          <PluginKeywords {...(plugin.keywords === undefined ? {} : { keywords: plugin.keywords })} />
          <PluginList
            {...(defaultBranch === undefined ? {} : { defaultBranch })}
            {...(plugin.commands === undefined ? {} : { items: plugin.commands })}
            repoPath={repoPath}
            {...(plugin.source === undefined ? {} : { source: plugin.source })}
            title="Commands"
          />
          <PluginList
            {...(defaultBranch === undefined ? {} : { defaultBranch })}
            {...(plugin.agents === undefined ? {} : { items: plugin.agents })}
            repoPath={repoPath}
            {...(plugin.source === undefined ? {} : { source: plugin.source })}
            title="Agents"
          />
          <PluginList
            {...(defaultBranch === undefined ? {} : { defaultBranch })}
            {...(plugin.mcpServers === undefined ? {} : { items: plugin.mcpServers })}
            repoPath={repoPath}
            {...(plugin.source === undefined ? {} : { source: plugin.source })}
            title="MCP Servers"
          />
        </dl>
      </CardContent>
    </Card>
  )
}
