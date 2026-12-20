import { describe, expect, it } from 'bun:test'
import type { PluginSource } from '../app/types/plugin.type.ts'
import { getGitHubRepository, getPluginComponentFileUrl, getPluginSourceLink } from './pluginComponentUrl.ts'

describe('getPluginComponentFileUrl', () => {
  const marketplaceRepo = 'anthropics/claude-plugins'
  const defaultBranch = 'main'

  describe('relative marketplace sources', () => {
    it('resolves component files from marketplace root', () => {
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, 'commands/test.md')).toBe(
        'https://github.com/anthropics/claude-plugins/blob/main/commands/test.md'
      )
    })

    it('resolves component files from relative subdirectory', () => {
      expect(getPluginComponentFileUrl('./plugins/test', marketplaceRepo, defaultBranch, 'agents/bot.md')).toBe(
        'https://github.com/anthropics/claude-plugins/blob/main/plugins/test/agents/bot.md'
      )
    })

    it('strips leading ./ in component file path', () => {
      expect(getPluginComponentFileUrl('./plugins/test', marketplaceRepo, defaultBranch, './agents/bot.md')).toBe(
        'https://github.com/anthropics/claude-plugins/blob/main/plugins/test/agents/bot.md'
      )
    })

    it('returns null if defaultBranch is missing for relative sources', () => {
      expect(getPluginComponentFileUrl('.', marketplaceRepo, undefined, 'commands/test.md')).toBeNull()
    })
  })

  describe('string github: sources', () => {
    it('resolves github: shorthand sources with HEAD ref', () => {
      expect(getPluginComponentFileUrl('github:owner/repo', marketplaceRepo, defaultBranch, 'commands/run.md')).toBe(
        'https://github.com/owner/repo/blob/HEAD/commands/run.md'
      )
    })

    it('strips .git suffix from github repository', () => {
      expect(getPluginComponentFileUrl('github:owner/repo.git', marketplaceRepo, defaultBranch, 'commands/run.md')).toBe(
        'https://github.com/owner/repo/blob/HEAD/commands/run.md'
      )
    })
  })

  describe('github object sources', () => {
    it('resolves object source with repo and default HEAD ref', () => {
      expect(getPluginComponentFileUrl({ source: 'github', repo: 'external/plugin' }, marketplaceRepo, defaultBranch, 'mcp.json')).toBe(
        'https://github.com/external/plugin/blob/HEAD/mcp.json'
      )
    })

    it('resolves object source with branch ref and subpath', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'github', repo: 'external/plugin', branch: 'v1.0', path: 'pkg/sub' },
          marketplaceRepo,
          defaultBranch,
          'commands/run.md'
        )
      ).toBe('https://github.com/external/plugin/blob/v1.0/pkg/sub/commands/run.md')
    })

    it('resolves object source using url and sha ref', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'github', url: 'https://github.com/external/plugin', sha: 'abcdef12' },
          marketplaceRepo,
          defaultBranch,
          'commands/run.md'
        )
      ).toBe('https://github.com/external/plugin/blob/abcdef12/commands/run.md')
    })

    it('prefers pinned commit over moving branch and ref', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'github', repo: 'external/plugin', commit: 'abcdef12', branch: 'main', ref: 'develop' },
          marketplaceRepo,
          defaultBranch,
          'commands/run.md'
        )
      ).toBe('https://github.com/external/plugin/blob/abcdef12/commands/run.md')
    })
  })

  describe('git-subdir object sources', () => {
    it('resolves git-subdir with specified path', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'git-subdir', url: 'https://github.com/external/monorepo', path: 'plugins/core', ref: 'develop' },
          marketplaceRepo,
          defaultBranch,
          'agents/helper.md'
        )
      ).toBe('https://github.com/external/monorepo/blob/develop/plugins/core/agents/helper.md')
    })

    it('resolves www.github.com URLs and canonicalizes the component link host', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'git-subdir', url: 'https://www.github.com/external/monorepo.git', path: 'plugins/core' },
          marketplaceRepo,
          defaultBranch,
          'agents/helper.md'
        )
      ).toBe('https://github.com/external/monorepo/blob/HEAD/plugins/core/agents/helper.md')
    })

    it('rejects lookalike GitHub hostnames', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'git-subdir', url: 'https://www.github.com.evil.test/external/monorepo', path: 'plugins/core' },
          marketplaceRepo,
          defaultBranch,
          'agents/helper.md'
        )
      ).toBeNull()
    })

    it('returns null if path is omitted in git-subdir', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'git-subdir', url: 'https://github.com/external/monorepo' },
          marketplaceRepo,
          defaultBranch,
          'agents/helper.md'
        )
      ).toBeNull()
    })
  })

  describe('security and validation', () => {
    it('rejects path traversal in file', () => {
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, '../secret.txt')).toBeNull()
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, 'a/../../secret.txt')).toBeNull()
    })

    it('rejects path traversal in plugin root', () => {
      expect(getPluginComponentFileUrl('./../escape', marketplaceRepo, defaultBranch, 'file.md')).toBeNull()
    })

    it('rejects absolute paths and backslashes', () => {
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, '/root/file.md')).toBeNull()
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, 'sub\\file.md')).toBeNull()
    })

    it('rejects ambiguous empty and dot segments in source and component paths', () => {
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, 'commands//run.md')).toBeNull()
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, 'commands/./run.md')).toBeNull()
      expect(getPluginComponentFileUrl('./plugins//core', marketplaceRepo, defaultBranch, 'commands/run.md')).toBeNull()
      expect(getPluginComponentFileUrl('./plugins/./core', marketplaceRepo, defaultBranch, 'commands/run.md')).toBeNull()
    })

    it('rejects newlines in paths', () => {
      expect(getPluginComponentFileUrl('.', marketplaceRepo, defaultBranch, 'sub/\nfile.md')).toBeNull()
    })

    it('returns null for undefined or unsupported sources', () => {
      expect(getPluginComponentFileUrl(undefined, marketplaceRepo, defaultBranch, 'file.md')).toBeNull()
      expect(getPluginComponentFileUrl('npm:package', marketplaceRepo, defaultBranch, 'file.md')).toBeNull()
      expect(
        getPluginComponentFileUrl({ source: 'unknown' as string, repo: 'owner/repo' }, marketplaceRepo, defaultBranch, 'file.md')
      ).toBeNull()
    })

    it('returns null for non-github URLs', () => {
      expect(
        getPluginComponentFileUrl(
          { source: 'github', url: 'https://gitlab.com/external/plugin' },
          marketplaceRepo,
          defaultBranch,
          'file.md'
        )
      ).toBeNull()
    })

    it('does not open component links at a different ref when the selected ref contains a dot segment', () => {
      for (const ref of ['.', 'release/./v1']) {
        expect(getPluginComponentFileUrl('.', marketplaceRepo, ref, './commands/run.md')).toBeNull()
        expect(
          getPluginComponentFileUrl({ source: 'github', repo: 'acme/demo', ref }, marketplaceRepo, defaultBranch, './commands/run.md')
        ).toBeNull()
        expect(
          getPluginComponentFileUrl(
            { source: 'git-subdir', url: 'https://github.com/acme/demo', path: './plugins/demo', ref },
            marketplaceRepo,
            defaultBranch,
            './commands/run.md'
          )
        ).toBeNull()
      }
    })

    it('rejects dot segments in GitHub repository identities and shorthand sources', () => {
      expect(getPluginComponentFileUrl('github:../plugins', marketplaceRepo, defaultBranch, 'file.md')).toBeNull()
      expect(getPluginComponentFileUrl('github:owner/repo.git/extra', marketplaceRepo, defaultBranch, 'file.md')).toBeNull()
      expect(getPluginComponentFileUrl({ source: 'github', repo: 'owner/.git' }, marketplaceRepo, defaultBranch, 'file.md')).toBeNull()
      expect(
        getPluginComponentFileUrl({ source: 'github', repo: 'https://[invalid' }, marketplaceRepo, defaultBranch, 'file.md')
      ).toBeNull()
    })

    it('normalizes GitHub repository URLs and .git suffixes', () => {
      expect(getGitHubRepository('https://www.github.com/Owner/Repo.git/')).toBe('Owner/Repo')
      expect(getGitHubRepository('https://github.com/Owner/Repo/tree/main')).toBeNull()
      expect(getGitHubRepository('https://github.com/Owner/Repo?token=1')).toBeNull()
      expect(getGitHubRepository('https://user:pass@github.com/Owner/Repo')).toBeNull()
      expect(getGitHubRepository('Owner/Repo/')).toBe('Owner/Repo')
      expect(getGitHubRepository(undefined)).toBeNull()
      expect(
        getPluginComponentFileUrl(
          { source: 'github', url: 'https://www.github.com/external/plugin.git' },
          marketplaceRepo,
          defaultBranch,
          'file.md'
        )
      ).toBe('https://github.com/external/plugin/blob/HEAD/file.md')
    })
  })
})

describe('getPluginSourceLink', () => {
  const repoPath = 'owner/repo'
  const defaultBranch = 'main'

  it('resolves relative sources, root sources, and GitHub shorthand', () => {
    expect(getPluginSourceLink(undefined, repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink('.', repoPath, defaultBranch)).toEqual({
      href: 'https://github.com/owner/repo',
      displayText: '.',
      ariaLabel: 'Open source repository owner/repo in a new tab',
    })
    expect(getPluginSourceLink('./plugins/review', repoPath, defaultBranch)).toEqual({
      href: 'https://github.com/owner/repo/blob/main/plugins/review',
      displayText: './plugins/review',
      ariaLabel: 'Open source file ./plugins/review in a new tab',
    })
    expect(getPluginSourceLink('plugins/review', repoPath, undefined)).toBeNull()
    expect(getPluginSourceLink('github:other-owner/other-repo.git', repoPath, defaultBranch)).toMatchObject({
      href: 'https://github.com/other-owner/other-repo',
      displayText: 'github:other-owner/other-repo.git',
    })
  })

  it('rejects unsafe source strings and shorthand identities', () => {
    expect(getPluginSourceLink('github:../plugins', repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink('../outside', repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink('npm:package', repoPath, defaultBranch)).toBeNull()
  })

  it('normalizes structured GitHub and URL sources', () => {
    expect(
      getPluginSourceLink({ source: 'github', repo: 'other-owner/other-repo.git', ref: 'feature/100%' }, repoPath, defaultBranch)
    ).toEqual({
      href: 'https://github.com/other-owner/other-repo/tree/feature/100%25',
      displayText: 'other-owner/other-repo.git',
      ariaLabel: 'Open source repository other-owner/other-repo in a new tab',
    })
    expect(getPluginSourceLink({ source: 'github', repo: '../plugins' }, repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink({ source: 'url', url: 'https://www.github.com/Owner/Repo.git/' }, repoPath, defaultBranch)).toEqual({
      href: 'https://github.com/Owner/Repo',
      displayText: 'https://www.github.com/Owner/Repo.git/',
      ariaLabel: 'Open source URL https://github.com/Owner/Repo in a new tab',
    })
    expect(getPluginSourceLink({ source: 'url', url: 'https://example.com/repo' }, repoPath, defaultBranch)).toEqual({
      href: 'https://example.com/repo',
      displayText: 'https://example.com/repo',
      ariaLabel: 'Open source URL https://example.com/repo in a new tab',
    })
    expect(getPluginSourceLink({ source: 'url', url: 'not a url' }, repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink({ source: 'url', url: '../plugins' }, repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink({ source: 'url' }, repoPath, defaultBranch)).toBeNull()
  })

  it('does not build GitHub file or directory links with dot-segment refs', () => {
    const ref = 'release/./v1'
    const path = './plugins/demo'
    expect(getPluginSourceLink(path, repoPath, ref)).toBeNull()
    expect(getPluginSourceLink({ source: 'github', repo: 'acme/demo', ref }, repoPath, defaultBranch)).toMatchObject({
      href: 'https://github.com/acme/demo',
    })
    expect(
      getPluginSourceLink({ source: 'git-subdir', url: 'https://github.com/acme/demo', path, ref }, repoPath, defaultBranch)
    ).toBeNull()
    expect(getPluginSourceLink({ source: 'legacy/path', repo: 'acme/demo', path, ref }, repoPath, defaultBranch)).toBeNull()
    expect(
      getPluginSourceLink({ source: 'git-subdir', url: 'https://git.example.org/acme/demo.git', path, ref }, repoPath, defaultBranch)
    ).toMatchObject({ href: 'https://git.example.org/acme/demo' })
  })

  it('links root git-subdir sources to the selected GitHub ref or the external repository', () => {
    for (const path of ['.', './']) {
      expect(
        getPluginSourceLink({ source: 'git-subdir', url: 'https://github.com/acme/demo', path, ref: 'v1' }, repoPath, defaultBranch)
      ).toMatchObject({ href: 'https://github.com/acme/demo/tree/v1' })
      expect(
        getPluginSourceLink({ source: 'git-subdir', url: 'https://git.example.org/acme/demo.git', path }, repoPath, defaultBranch)
      ).toMatchObject({ href: 'https://git.example.org/acme/demo' })
    }
  })

  it('resolves git-subdir and legacy object source shapes while rejecting unsafe paths', () => {
    expect(
      getPluginSourceLink(
        { source: 'git-subdir', url: 'https://github.com/other-owner/other-repo.git/', path: './plugins/my-plugin', ref: 'main' },
        repoPath,
        defaultBranch
      )
    ).toEqual({
      href: 'https://github.com/other-owner/other-repo/tree/main/plugins/my-plugin',
      displayText: './plugins/my-plugin',
      ariaLabel: 'Open source directory ./plugins/my-plugin in a new tab',
    })
    expect(
      getPluginSourceLink(
        { source: 'git-subdir', url: 'https://git.example.org/team/repo.git', path: 'plugins/my-plugin' },
        repoPath,
        defaultBranch
      )
    ).toMatchObject({ href: 'https://git.example.org/team/repo' })
    expect(
      getPluginSourceLink(
        { source: 'git-subdir', url: 'https://github.com/owner/repo/tree/main', path: 'plugins/x' },
        repoPath,
        defaultBranch
      )
    ).toBeNull()
    expect(
      getPluginSourceLink({ source: 'git-subdir', url: 'ftp://example.com/team/repo', path: 'plugins/x' }, repoPath, defaultBranch)
    ).toBeNull()
    expect(getPluginSourceLink({ source: 'git-subdir', url: 'not a url', path: 'plugins/x' }, repoPath, defaultBranch)).toBeNull()
    expect(
      getPluginSourceLink({ source: 'git-subdir', url: 'https://github.com/owner/repo', path: '../x' }, repoPath, defaultBranch)
    ).toBeNull()

    const legacyPath = { source: 'plugins/fallback.json', repo: 'elsewhere/shared-plugins', branch: 'main' } satisfies PluginSource
    expect(getPluginSourceLink(legacyPath, repoPath, defaultBranch)).toEqual({
      href: 'https://github.com/elsewhere/shared-plugins/blob/main/plugins/fallback.json',
      displayText: 'plugins/fallback.json',
      ariaLabel: 'Open source file plugins/fallback.json in a new tab',
    })
    expect(
      getPluginSourceLink(
        { source: 'legacy/path', url: 'https://github.com/group/repo.git', path: 'plugins/special.json' },
        repoPath,
        defaultBranch
      )
    ).toMatchObject({ href: 'https://github.com/group/repo/blob/HEAD/plugins/special.json' })
    expect(getPluginSourceLink({ source: 'legacy/path', url: 'not a url' }, repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink({ source: 'legacy/path', url: 'not a url', path: 'plugins/x' }, repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink({ source: 'legacy/path', repo: 'owner/..' }, repoPath, defaultBranch)).toBeNull()
    expect(getPluginSourceLink({ source: 'npm', repo: 'owner/repo' }, repoPath, defaultBranch)).toBeNull()
  })
})
