# Standalone M2c test package, independent of the legacy shell and release bundle.
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parent
out = root.parents[1] / 'tmp' / 'pi-m2c-sensor.eext'
out.parent.mkdir(exist_ok=True)
with ZipFile(out, 'w', compression=ZIP_DEFLATED) as archive:
    archive.write(root / 'extension.json', 'extension.json')
    archive.write(root / 'index.js', 'dist/index.js')
print(out)
