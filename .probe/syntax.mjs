// Syntax-check each file passed on the command line as an ES module, without
// running it. `--check` is not usable through Electron's node, so parse with
// vm.SourceTextModule (needs --experimental-vm-modules).
import fs from 'node:fs'
import vm from 'node:vm'

let bad = 0
for (const file of process.argv.slice(2)) {
  const code = fs.readFileSync(file, 'utf8')
  try {
    // eslint-disable-next-line no-new
    new vm.SourceTextModule(code, { identifier: file })
    console.log(`OK   ${file}`)
  } catch (error) {
    bad += 1
    console.log(`FAIL ${file}`)
    console.log(`     ${error.message}`)
  }
}
process.exit(bad === 0 ? 0 : 1)
