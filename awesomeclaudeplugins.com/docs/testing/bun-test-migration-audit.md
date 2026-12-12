# Аудит миграции тестов на Bun

Дата проверки: 2026-12-12. Репозиторий: `awesomeclaudeplugins.com`.

## Сверка коммитов и количества тестов

- До миграции `96fa81855c9908661141dcfe4d2dedd125a2f126`: 131 тестовый файл в перечисленном ниже охвате.
- Миграция `fcd3ec35c74b3a4db36d55528bd21f7d500c80e2`: 132 файла.
- Актуальный `origin/main` после добавления coverage runner `769b06edf91b6ea015e683b0c64bc8e50c8dd643`: 132 файла. Единственное добавление между baseline и миграцией — `shared/catalog-snapshot/test/sqliteDatabase.test.mjs`; coverage commit test inventory не изменил.
- Crawler: падение `837 → 829` вызвано тем, что девять значений в `crawler/src/github/standalonePluginContract.test.ts` были сведены из `it.each` в один `it` с циклом. Все девять значений и `toThrow(StandalonePluginFormatError)` оставались в цикле; потерялось восемь отдельно отображаемых тестовых случаев, а не сценарии или assertions. Возвращён параметризованный `it.each`, адаптированный к Bun; итог — 837 тестов.
- Сравнение AST-вызовов assertions по всему охвату: 3 779 на baseline и 3 790 после миграции; ни в одном файле их число не уменьшилось. Увеличение связано с новыми проверками и добавленным SQLite test file.

## Обнаружение тестов

- `bun test src` пропускал тест под скрытым каталогом `.well-known`. Путь `./src/app/.well-known/api-catalog/route.test.ts` добавлен в группу `unit` в `ui/scripts/run-test-groups.ts`, поэтому он выполняется и при обычном запуске, и при coverage; файл дал 3/3.
- `ui/src/app/browse/[page]/page.test.tsx` запускается командой `bun test --preload=./src/test/setupSmallCatalog.ts './src/app/browse/[page]/page.test.tsx'`: 1/1. Тест также входит в параллельную группу после миграции; отдельный PR для известного исправления обнаружения не создавался.
- `ui:test:unit` разделяет 61 тестовый файл `ui/src`: 53 файла в параллельной группе с preload и 8 тестов реального каталога в отдельном последовательном запуске без preload; затем выполняются 4 файла `ui/scripts`.
- Playwright запускает 12 обычных E2E-файлов; отдельная standalone-команда запускает 13-й.
- В указанных каталогах не обнаружено новых `.skip`, `.todo` или `.only`.

## Изоляция, моки и SQLite

- `setupSmallCatalog.ts` создаёт `mkdtemp` fixture, сохраняет и восстанавливает `CATALOG_SQLITE_PATH` и `CATALOG_MANIFEST_PATH`, закрывает SQLite reader и markdown SQLite cache, затем удаляет временный каталог. Ошибка подготовки также восстанавливает env и удаляет файлы.
- Фикстура `pluginSearch.test.ts` и каталоги `prepareCatalog.test.ts` теперь уникальны для запуска и удаляются после тестов. Подтверждённый запуск plugin-search: 8/8; новых fixture-директорий после него не осталось.
- Исправлено освобождение глобального SQLite reader в `catalogSearchSharing.test.ts`. Закрытие добавлено для реальных SQLite читателей в `contract.test.ts`, `route.test.ts`, `catalogStore.test.ts`, `schemas/catalogData.test.ts`, `markdownPaths.test.ts`, `proxy.test.ts`, `sqliteEquivalence.test.ts` и `sqliteBackendIntegration.test.ts`; последние два файла также закрывают отдельное соединение markdown-path DB.
- Реальные SQLite-группы исполняются без preload fixture. Для проверки использован опубликованный snapshot на 90 208 записей с SHA-256 `c1d63d121114c78ee96e4d18a60ab4cbc33f7517606b61f03b1395cc47f2c048`. Его внешняя копия использовалась для SQLite-тестов; точная копия во временном `ui/src/data` понадобилась скриптовым тестам, читающим стандартный путь напрямую. SHA-256 проверен до и после тестов; обе временные копии удаляются после проверки.
- Проверены `vi.mock`, `mock.module`, spies, fake timers, parameterized tests, async assertions и hooks фактическими Bun-прогонами. `vi.hoisted` не используется; fake timers восстанавливаются в `afterEach`/`finally`. Тесты реального каталога запускаются отдельным процессом без preload-моков; очистка mock functions не используется как способ снять замену модуля.

## Результаты команд

- `crawler`: `bun run test` — 837/837, два параллельных повтора; последовательный запуск (`bun run build` + `bun test --max-concurrency=1 ...`) — 837/837; `bun run test:integration` — 4/4.
- Snapshot: `bun run test:snapshot` — 24/24 в 8 файлах.
- UI: `bun run test:unit` — два полных повтора; каждый: 439/439 в 53 параллельных файлах, 48/48 в 8 последовательных файлах, 26/26 в 4 script-файлах.
- UI Playwright: `bun run test:e2e` — 162/162; `bun run test:e2e:standalone` — 10/10.
- После добавления SQLite cleanup hooks повторно прошли целевые markdown-path тесты backend integration и equivalence — 2/2.
- Дополнительно: точечный browse-page тест — 1/1; `bun run typecheck`; Biome check изменённых файлов UI и crawler; `git diff --check`.

## Полный перечень файлов

### ui/src (61)

- `ui/src/app/.well-known/api-catalog/route.test.ts`
- `ui/src/app/[...repo]/page.test.ts`
- `ui/src/app/api/catalog/contract.test.ts`
- `ui/src/app/api/catalog/pluginSearch.test.ts`
- `ui/src/app/api/catalog/route.test.ts`
- `ui/src/app/api/markdown/[...repo]/route.test.ts`
- `ui/src/app/api/reports/route.test.ts`
- `ui/src/app/api/vitals/route.test.ts`
- `ui/src/app/browse/[page]/page.test.tsx`
- `ui/src/app/og/[owner]/[repo]/route.test.ts`
- `ui/src/app/page.test.ts`
- `ui/src/app/sitemap.routes.test.ts`
- `ui/src/app/sitemap.test.ts`
- `ui/src/app/SKILL.md/route.test.ts`
- `ui/src/app/types/marketplaceContract.test.ts`
- `ui/src/app/types/plugin.type.test.ts`
- `ui/src/app/types/standalonePluginContract.test.ts`
- `ui/src/components/common/web-vitals.test.ts`
- `ui/src/components/repo/backToRepositoriesLink.test.ts`
- `ui/src/components/repo/pluginSource.test.ts`
- `ui/src/components/repo/standaloneSource.test.ts`
- `ui/src/components/search/pendingSearchUrls.test.ts`
- `ui/src/components/stats/statsPage.test.ts`
- `ui/src/components/stats/statsView.test.ts`
- `ui/src/lib/analytics.test.ts`
- `ui/src/lib/catalog.test.ts`
- `ui/src/lib/catalogDates.test.ts`
- `ui/src/lib/catalogFixtureStore.test.ts`
- `ui/src/lib/catalogQuality.test.ts`
- `ui/src/lib/catalogRequestSlot.test.ts`
- `ui/src/lib/catalogScroll.test.ts`
- `ui/src/lib/catalogSearchSharing.test.ts`
- `ui/src/lib/catalogStore.test.ts`
- `ui/src/lib/connectSrc.test.ts`
- `ui/src/lib/discovery.test.ts`
- `ui/src/lib/fuzzySearch.test.ts`
- `ui/src/lib/installCommand.test.ts`
- `ui/src/lib/liveRepository.test.ts`
- `ui/src/lib/llmsText.test.ts`
- `ui/src/lib/markdown.test.ts`
- `ui/src/lib/markdownPaths.test.ts`
- `ui/src/lib/metadata.test.ts`
- `ui/src/lib/optionalSessionStorage.test.ts`
- `ui/src/lib/pluginComponentUrl.test.ts`
- `ui/src/lib/prepareCatalog.test.ts`
- `ui/src/lib/rateLimit.test.ts`
- `ui/src/lib/repoPageMetadata.test.ts`
- `ui/src/lib/repositoryIdentity.test.ts`
- `ui/src/lib/repositoryManifest.test.ts`
- `ui/src/lib/repositorySnapshot.test.ts`
- `ui/src/lib/repoStructuredData.test.ts`
- `ui/src/lib/searchQuery.test.ts`
- `ui/src/lib/security.test.ts`
- `ui/src/lib/sqliteBackendIntegration.test.ts`
- `ui/src/lib/sqliteEquivalence.test.ts`
- `ui/src/lib/standalonePluginInstructions.test.ts`
- `ui/src/lib/utils.test.ts`
- `ui/src/lib/webVitalsPath.test.ts`
- `ui/src/proxy.test.ts`
- `ui/src/schemas/catalogData.test.ts`
- `ui/src/schemas/github.schema.test.ts`

### ui/scripts (4)

- `ui/scripts/benchmark-catalog-memory.test.mjs`
- `ui/scripts/indexnow-changes.test.mjs`
- `ui/scripts/indexnow-runtime.test.mjs`
- `ui/scripts/indexnow-state.test.mjs`

### ui/tests/e2e (13)

- `ui/tests/e2e/browse.spec.ts`
- `ui/tests/e2e/catalog-load-error.spec.ts`
- `ui/tests/e2e/catalog-request-slot.spec.ts`
- `ui/tests/e2e/directory.spec.ts`
- `ui/tests/e2e/global-error.spec.ts`
- `ui/tests/e2e/malformed-paths.spec.ts`
- `ui/tests/e2e/md-suffixed-repo.spec.ts`
- `ui/tests/e2e/repo-detail.spec.ts`
- `ui/tests/e2e/scroll-restoration.spec.ts`
- `ui/tests/e2e/search-state-sync.spec.ts`
- `ui/tests/e2e/sitemap.spec.ts`
- `ui/tests/e2e/standalone-plugin.spec.ts`
- `ui/tests/e2e/stats-cache.spec.ts`

### crawler/src (40)

- `crawler/src/config.test.ts`
- `crawler/src/crawl/discover.test.ts`
- `crawler/src/crawl/discoverRepositories.test.ts`
- `crawler/src/crawl/enrich.test.ts`
- `crawler/src/crawl/healthCheck.test.ts`
- `crawler/src/crawl/runCrawl.test.ts`
- `crawler/src/github/client.test.ts`
- `crawler/src/github/identifiers.test.ts`
- `crawler/src/github/marketplace.test.ts`
- `crawler/src/github/marketplaceCacheVersion.test.ts`
- `crawler/src/github/marketplaceContract.test.ts`
- `crawler/src/github/pluginSummaries.test.ts`
- `crawler/src/github/rateBudget.test.ts`
- `crawler/src/github/repositorySearchQueries.test.ts`
- `crawler/src/github/searchFamilies.test.ts`
- `crawler/src/github/standalonePluginCacheVersion.test.ts`
- `crawler/src/github/standalonePluginContract.test.ts`
- `crawler/src/notify/telegram.test.ts`
- `crawler/src/output/catalogSnapshot.test.ts`
- `crawler/src/output/exportDraft.test.ts`
- `crawler/src/output/publicCatalog.test.ts`
- `crawler/src/output/readme.test.ts`
- `crawler/src/output/splitCatalog.test.ts`
- `crawler/src/output/statsDraft.test.ts`
- `crawler/src/output/validate.test.ts`
- `crawler/src/output/validateReadme.test.ts`
- `crawler/src/publish/artifactPublisher.test.ts`
- `crawler/src/publish/artifactRetention.test.ts`
- `crawler/src/publish/githubGit.test.ts`
- `crawler/src/publish/publishRun.test.ts`
- `crawler/src/service/execute.test.ts`
- `crawler/src/storage/discoveryCandidates.test.ts`
- `crawler/src/storage/discoveryRanges.test.ts`
- `crawler/src/storage/inspect.test.ts`
- `crawler/src/storage/maintenance.test.ts`
- `crawler/src/storage/rejectedCandidates.test.ts`
- `crawler/src/storage/repositories.test.ts`
- `crawler/src/storage/runs.test.ts`
- `crawler/src/storage/schema.test.ts`
- `crawler/src/storage/standaloneStorage.test.ts`

### crawler/test (6)

- `crawler/test/cli.test.ts`
- `crawler/test/db.test.ts`
- `crawler/test/integration/pipeline.test.ts`
- `crawler/test/integration/standalonePlugin.test.ts`
- `crawler/test/integration/uiContract.test.ts`
- `crawler/test/progress.test.ts`

### shared/catalog-snapshot/test (8)

- `shared/catalog-snapshot/test/duplicateIdsAndCasePaths.test.mjs`
- `shared/catalog-snapshot/test/manifestKindsAndSummaries.test.mjs`
- `shared/catalog-snapshot/test/readerAndValidation.test.mjs`
- `shared/catalog-snapshot/test/searchEquivalence.test.mjs`
- `shared/catalog-snapshot/test/snapshotPreservesPublishedRecords.test.mjs`
- `shared/catalog-snapshot/test/sqliteDatabase.test.mjs`
- `shared/catalog-snapshot/test/streamedFingerprintMatchesLegacy.test.mjs`
- `shared/catalog-snapshot/test/timestampsAndOptionalFields.test.mjs`
