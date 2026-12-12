import type { ComponentProps } from 'react'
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

type PluginListProps = ComponentProps<typeof PluginList>

type PluginCardListProps = {
  title: PluginListProps['title']
  items: PluginListProps['items']
  repoPath: PluginListProps['repoPath']
  defaultBranch: PluginListProps['defaultBranch']
  source: PluginListProps['source']
}

type PluginCardActionProps = {
  marketplaceName: string | undefined
  owner: string | undefined
  plugin: Plugin
  repoName: string | undefined
  repoPath: string
  manifestKind: PluginCardProps['manifestKind'] | undefined
}

type PluginCardDetailsProps = {
  defaultBranch: string | undefined
  plugin: Plugin
  repoPath: string
}

function PluginCardHeader({ plugin }: { plugin: Plugin }) {
  return (
    <PluginHeader
      {...(plugin.category === undefined ? {} : { category: plugin.category })}
      {...(plugin.name === undefined ? {} : { name: plugin.name })}
      {...(plugin.version === undefined ? {} : { version: plugin.version })}
    />
  )
}

function MarketplacePluginAction({ marketplaceName, owner, plugin, repoName, repoPath }: Omit<PluginCardActionProps, 'manifestKind'>) {
  if (!plugin.name) return null

  return (
    <InstallCommand
      {...(marketplaceName === undefined ? {} : { marketplaceName })}
      {...(owner === undefined ? {} : { owner })}
      {...(plugin.id === undefined ? {} : { pluginId: plugin.id })}
      pluginName={plugin.name}
      {...(repoName === undefined ? {} : { repoName })}
      repoPath={repoPath}
    />
  )
}

function PluginCardAction({ manifestKind, ...props }: PluginCardActionProps) {
  if (manifestKind === 'standalone-plugin') {
    const { owner, repoName } = props
    return owner && repoName ? <StandalonePluginLoad owner={owner} repoName={repoName} /> : null
  }
  return <MarketplacePluginAction {...props} />
}

function PluginCardList({ title, items, repoPath, defaultBranch, source }: PluginCardListProps) {
  return (
    <PluginList
      {...(defaultBranch === undefined ? {} : { defaultBranch })}
      {...(items === undefined ? {} : { items })}
      repoPath={repoPath}
      {...(source === undefined ? {} : { source })}
      title={title}
    />
  )
}

function PluginCardLists({ defaultBranch, plugin, repoPath }: PluginCardDetailsProps) {
  return (
    <>
      <PluginCardList defaultBranch={defaultBranch} items={plugin.commands} repoPath={repoPath} source={plugin.source} title="Commands" />
      <PluginCardList defaultBranch={defaultBranch} items={plugin.agents} repoPath={repoPath} source={plugin.source} title="Agents" />
      <PluginCardList
        defaultBranch={defaultBranch}
        items={plugin.mcpServers}
        repoPath={repoPath}
        source={plugin.source}
        title="MCP Servers"
      />
    </>
  )
}

function PluginCardDetails({ defaultBranch, plugin, repoPath }: PluginCardDetailsProps) {
  return (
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
        <PluginCardLists defaultBranch={defaultBranch} plugin={plugin} repoPath={repoPath} />
      </dl>
    </CardContent>
  )
}

export function PluginCard({ marketplaceName, plugin, repoPath, repo, manifestKind }: PluginCardProps) {
  const [ownerFromPath, repoFromPath] = repoPath.split('/')
  const owner = repo?.owner?.login ?? ownerFromPath
  const repoName = repo?.name ?? repoFromPath
  const defaultBranch = repo?.default_branch

  return (
    <Card className="group hover:border-primary/30 hover:from-muted hover:to-background w-full transition-all duration-300 hover:bg-linear-to-tl">
      <PluginCardHeader plugin={plugin} />
      <PluginCardAction
        manifestKind={manifestKind}
        marketplaceName={marketplaceName}
        owner={owner}
        plugin={plugin}
        repoName={repoName}
        repoPath={repoPath}
      />
      <PluginCardDetails defaultBranch={defaultBranch} plugin={plugin} repoPath={repoPath} />
    </Card>
  )
}
