"""Compresses models-src/*, splits them into pieces under 20 MB (so any free host accepts them) and writes app/models/models.json."""
import glob, gzip, hashlib, json, os
from concurrent.futures import ThreadPoolExecutor
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
src, out, size = os.path.join(root, 'models-src'), os.path.join(root, 'app', 'models'), 20_000_000
os.makedirs(out, exist_ok=True)
for old in glob.glob(os.path.join(out, '*.bin')): os.remove(old)

def pack(name):
    data = open(os.path.join(src, name), 'rb').read()
    small, parts = gzip.compress(data, 9, mtime=0), []
    for i in range(0, len(small), size):
        part = f"{name.rsplit('.', 1)[0]}-gz{i // size + 1}.bin"
        open(os.path.join(out, part), 'wb').write(small[i:i + size])
        parts.append(part)
    kind = {'best': 'best', 'speech': 'light'}.get(name.split('-')[0])  # files only one of the two engines needs
    return {'name': name, **({'set': kind} if kind else {}), 'bytes': len(data), 'packed': len(small), 'sha256': hashlib.sha256(data).hexdigest(), 'parts': parts}

with ThreadPoolExecutor() as pool: files = list(pool.map(pack, sorted(os.listdir(src))))
json.dump({'files': files}, open(os.path.join(out, 'models.json'), 'w'), indent=1)
for k in ('best', 'light'): print(k, 'download', round(sum(f['packed'] for f in files if f.get('set') in (None, k)) / 1e6), 'MB')
