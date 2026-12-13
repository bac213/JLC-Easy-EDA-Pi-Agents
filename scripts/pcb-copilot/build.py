import json
import sys
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
from subprocess import check_output

root = Path(__file__).resolve().parent
out = root.parents[1] / 'tmp' / 'pi-pcb-copilot.eext'
out.parent.mkdir(exist_ok=True)
if sys.argv[1:] == ['--launcher']:
    manifest = json.loads((root / 'extension.json').read_text(encoding='utf8'))
    manifest['version'] = '0.3.0'
    manifest['description'] = '在本机 Pinion 中预览外围整理，仅传递 PCB 标签页标识。'
    manifest['headerMenus']['pcb'][0]['menuItems'][0]['title'] = '整理外围 · 在 Pinion 预览'
    out = out.with_name('pi-pcb-launcher.eext')
    with ZipFile(out, 'w', compression=ZIP_DEFLATED) as archive:
        archive.writestr('extension.json', json.dumps(manifest, ensure_ascii=False))
        archive.write(root / 'launcher.js', 'dist/index.js')
    print(out)
    sys.exit(0)
if len(sys.argv) != 1:
    raise SystemExit('Usage: build.py [--launcher]')

entry = check_output(['node', '--input-type=module', '-e', '''
import {bundle} from '../../packages/agent-daemon/scripts/pcb-bundle.mjs';
import {pathToFileURL} from 'node:url';
process.stdout.write(await bundle(pathToFileURL('index.js'), 'edaEsbuildExportName'));
'''], cwd=root)
html = (root / 'index.html').read_text(encoding='utf8')
bridge = (root / 'bridge.js').read_text(encoding='utf8')
with ZipFile(out, 'w', compression=ZIP_DEFLATED) as archive:
    archive.write(root / 'extension.json', 'extension.json')
    archive.writestr('dist/index.js', entry)
    archive.writestr('iframe/index.html', html.replace('<!--BRIDGE-->', '<script>' + bridge + '</script>'))
print(out)
