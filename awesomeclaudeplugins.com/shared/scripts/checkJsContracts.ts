import ts from 'typescript'
import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

const sharedDirectory = resolve(process.cwd(), 'shared')
const configPath = resolve(sharedDirectory, 'tsconfig.typecheck.json')
const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
if (configFile.error) {
  console.error(ts.flattenDiagnosticMessageText(configFile.error.messageText, '\n'))
  process.exitCode = 1
  throw new Error('Could not read the shared JavaScript typecheck configuration')
}

const parsedConfig = ts.parseJsonConfigFileContent(configFile.config, ts.sys, sharedDirectory, undefined, configPath)
const normalizedSharedDirectory = resolve(sharedDirectory)
const compilerHost = ts.createCompilerHost(parsedConfig.options)
compilerHost.resolveModuleNames = (moduleNames, containingFile) =>
  moduleNames.map((moduleName) => {
    if (moduleName.endsWith('.js') && !containingFile.endsWith('.d.ts')) {
      const implementationPath = resolve(dirname(containingFile), moduleName)
      const pathFromShared = relative(normalizedSharedDirectory, implementationPath)
      const isInsideShared = pathFromShared !== '..' && !pathFromShared.startsWith(`..${sep}`) && !isAbsolute(pathFromShared)
      if (isInsideShared && ts.sys.fileExists(implementationPath)) {
        return {
          resolvedFileName: implementationPath,
          extension: ts.Extension.Js,
          isExternalLibraryImport: false,
        }
      }
    }
    return ts.resolveModuleName(moduleName, containingFile, parsedConfig.options, compilerHost).resolvedModule
  })

const program = ts.createProgram(parsedConfig.fileNames, parsedConfig.options, compilerHost)
const diagnostics = ts.getPreEmitDiagnostics(program)
if (diagnostics.length > 0) {
  console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: ts.sys.getCurrentDirectory,
    getCanonicalFileName: (fileName) => fileName,
    getNewLine: () => ts.sys.newLine,
  }))
  process.exitCode = 1
  throw new Error('The shared implementation/declaration contract program has TypeScript errors')
}

const checker = program.getTypeChecker()
const packageDirectories = ['catalog-contract', 'catalog-snapshot']
const contractErrors: string[] = []

const configuredImplementations = parsedConfig.fileNames
  .filter((fileName) => fileName.endsWith('.js'))
  .map((fileName) => resolve(fileName))
  .sort()
const discoveredImplementations = packageDirectories
  .flatMap((packageName) => ts.sys.readDirectory(resolve(sharedDirectory, packageName, 'src'), ['.js']))
  .map((fileName) => resolve(fileName))
  .sort()
if (JSON.stringify(configuredImplementations) !== JSON.stringify(discoveredImplementations)) {
  const configured = new Set(configuredImplementations)
  const discovered = new Set(discoveredImplementations)
  for (const missing of discoveredImplementations.filter((fileName) => !configured.has(fileName))) {
    contractErrors.push(`${relative(sharedDirectory, missing)} is missing from tsconfig.typecheck.json files`)
  }
  for (const stale of configuredImplementations.filter((fileName) => !discovered.has(fileName))) {
    contractErrors.push(`${relative(sharedDirectory, stale)} is listed in tsconfig.typecheck.json but no longer exists`)
  }
}

function valueExports(sourceFile: ts.SourceFile): Map<string, ts.Symbol> {
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
  if (!moduleSymbol) return new Map()
  return new Map(
    checker
      .getExportsOfModule(moduleSymbol)
      .filter((symbol) => {
        const isTypeOnlyExport = symbol.getDeclarations()?.some((declaration) =>
          ts.isExportSpecifier(declaration) &&
          (declaration.isTypeOnly ||
            (ts.isExportDeclaration(declaration.parent.parent) && declaration.parent.parent.isTypeOnly)),
        )
        if (isTypeOnlyExport) return false
        const target = (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol
        return (target.flags & ts.SymbolFlags.Value) !== 0
      })
      .map((symbol) => [symbol.getName(), symbol]),
  )
}

function sourceFileAt(path: string): ts.SourceFile | undefined {
  const resolvedPath = resolve(path)
  return program.getSourceFiles().find((sourceFile) => resolve(sourceFile.fileName) === resolvedPath)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

for (const packageName of packageDirectories) {
  const packageDirectory = resolve(sharedDirectory, packageName)
  const packageJson: unknown = JSON.parse(readFileSync(resolve(packageDirectory, 'package.json'), 'utf8'))
  if (!isRecord(packageJson) || !isRecord(packageJson.exports)) {
    contractErrors.push(`${packageName} must define an exports object in package.json`)
    continue
  }

  for (const [entryPoint, packageExport] of Object.entries(packageJson.exports)) {
    if (!isRecord(packageExport) || typeof packageExport.import !== 'string' || typeof packageExport.types !== 'string') {
      contractErrors.push(`${packageName}${entryPoint.slice(1)} must define both import and types targets`)
      continue
    }

    const implementationPath = resolve(packageDirectory, packageExport.import)
    const declarationPath = resolve(packageDirectory, packageExport.types)
    const implementation = sourceFileAt(implementationPath)
    const declaration = sourceFileAt(declarationPath)
    if (!implementation || !declaration) {
      contractErrors.push(`${packageName}${entryPoint.slice(1)} is missing a checked implementation or declaration source`)
      continue
    }

    const actualExports = valueExports(implementation)
    const declaredExports = valueExports(declaration)
    for (const name of actualExports.keys()) {
      if (!declaredExports.has(name)) {
        contractErrors.push(`${packageName}${entryPoint.slice(1)} exports runtime value "${name}" without a declaration`)
      }
    }
    for (const name of declaredExports.keys()) {
      if (!actualExports.has(name)) {
        contractErrors.push(`${packageName}${entryPoint.slice(1)} declares runtime value "${name}" with no implementation export`)
      }
    }

    for (const [name, actualSymbol] of actualExports) {
      const declaredSymbol = declaredExports.get(name)
      if (!declaredSymbol) continue
      const actualType = checker.getTypeOfSymbolAtLocation(actualSymbol, implementation)
      const declaredType = checker.getTypeOfSymbolAtLocation(declaredSymbol, declaration)
      if (!checker.isTypeAssignableTo(actualType, declaredType)) {
        const actualText = checker.typeToString(actualType, implementation, ts.TypeFormatFlags.NoTruncation)
        const declaredText = checker.typeToString(declaredType, declaration, ts.TypeFormatFlags.NoTruncation)
        contractErrors.push(
          `${packageName}${entryPoint.slice(1)}.${name} implementation type ${actualText} does not satisfy declaration ${declaredText}`,
        )
      }
    }
  }
}

if (contractErrors.length > 0) {
  console.error(contractErrors.map((error) => `- ${error}`).join('\n'))
  process.exitCode = 1
  throw new Error('Shared JavaScript exports do not match their declarations')
}

console.log(`Checked implementation exports against declarations for ${packageDirectories.join(' and ')}.`)
