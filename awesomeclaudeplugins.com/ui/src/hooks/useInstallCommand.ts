import { trackCopyPluginInstall } from '../lib/analytics.ts'
import { getDirectPluginInstallCommand, getPluginInstallCommand, isPluginInstallCommandVerified } from '../lib/installCommand.ts'
import { useCopyFeedback } from './useCopyFeedback.ts'

export type UseInstallCommandOptions = {
  pluginName?: string
  marketplaceName?: string
  pluginId?: string
  repoPath?: string
  owner?: string
  repoName?: string
}

/** Generates a verified one-step install command and manages copy feedback. */
export function useInstallCommand(options: UseInstallCommandOptions) {
  const { copy, copyError, isCopied } = useCopyFeedback()
  const { pluginName, marketplaceName, pluginId, repoPath, owner, repoName } = options
  const [pathOwner, pathRepo] = (repoPath ?? '').split('/')
  const resolvedOwner = owner ?? pathOwner
  const resolvedRepoName = repoName ?? pathRepo
  const marketplaceIsInstallable = isPluginInstallCommandVerified(pluginId ?? pluginName, marketplaceName)
  const directCommand = marketplaceIsInstallable
    ? getDirectPluginInstallCommand({
        ...(pluginName === undefined ? {} : { pluginName }),
        ...(pluginId === undefined ? {} : { pluginId }),
        ...(marketplaceName === undefined ? {} : { marketplaceName }),
        ...(resolvedOwner === undefined ? {} : { owner: resolvedOwner }),
        ...(resolvedRepoName === undefined ? {} : { repoName: resolvedRepoName }),
      })
    : null
  const fallbackCommand = getPluginInstallCommand({
    ...(pluginName === undefined ? {} : { pluginName }),
    ...(pluginId === undefined ? {} : { pluginId }),
    ...(marketplaceName === undefined ? {} : { marketplaceName }),
  })
  const installCommand = directCommand ?? fallbackCommand
  const isVerified = Boolean(directCommand) || marketplaceIsInstallable

  const handleCopyClick = async () => {
    if (!(installCommand && isVerified)) return
    if (await copy(installCommand, 'Unable to copy the install command. Select and copy it manually.')) {
      trackCopyPluginInstall()
    }
  }

  return { copyError, handleCopyClick, installCommand, isCopied, isVerified, isDirectInstall: Boolean(directCommand) }
}
