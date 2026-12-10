import { build } from 'esbuild'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeBuildInfo } from '../../scripts/build-info.mjs'

const pkgRoot = dirname(fileURLToPath(import.meta.url))
const dist = join(pkgRoot, 'dist')
await build({
  entryPoints: [join(pkgRoot, 'src/index.ts')],
  outfile: join(dist, 'engine.js'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
})
await mkdir(join(dist, 'page'), { recursive: true })
await copyFile(join(pkgRoot, 'index.html'), join(dist, 'page/index.html'))
const { workstudio } = await import(pathToFileURL(join(dist, 'engine.js')).href)
const commands = Object.entries(workstudio.commands).map(([name, { summary, args }]) => ({ name, summary, args }))
await writeFile(join(pkgRoot, 'commands.json'), JSON.stringify({ commands }, null, 2) + '\n')
await writeFile(join(pkgRoot, 'api.json'), JSON.stringify({
  id: 'search', resources: [], events: false,
  commands: commands.map(({ name, args }) => ({ name, args })),
}, null, 2) + '\n')
await writeFile(join(pkgRoot, 'api.d.ts'), 'export interface PluginApi {\n  commands: {\n    "search.query": { input: Record<string, unknown>; output: unknown };\n  };\n}\n')
writeBuildInfo({ pkgRoot, repoRoot: resolve(pkgRoot, '../..') })
