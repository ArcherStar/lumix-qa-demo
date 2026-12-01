import argparse
import json
import pathlib
import re

import pymupdf

ROOT = pathlib.Path(__file__).resolve().parents[2]
NL = chr(10)
CHUNK_LIMIT = 450
SPARSE_LIMIT = 60
ZOOM = 2.5


def page_lines(text, page_no):
    lines = [x.strip() for x in text.split(NL)]
    lines = [x for x in lines if x]
    heading = lines[0] if lines else ''
    body = lines[1:] if lines else []
    body = [x for x in body if not (x.isdigit() and int(x) == page_no)]
    return heading, body


def body_text_dots(body):
    return sum(x.count('.....') for x in body)


def paragraphs(lines):
    paras = []
    step = None
    for ln in lines:
        if ln.isdigit() and len(ln) <= 2:
            step = ln
            continue
        starts_new = (step is not None) or (ln[0] in '≥•') or (not paras) or paras[-1].endswith(('。', ':', '：'))
        if ln[0] == '≥':
            ln = '• ' + ln[1:].lstrip()
        if step is not None:
            ln = step + '. ' + ln
            step = None
        if starts_new:
            paras.append(ln)
        else:
            sep = ' ' if (paras[-1][-1].isascii() and ln[0].isascii()) else ''
            paras[-1] += sep + ln
    return paras


def chunk_paras(paras):
    out = []
    cur = ''
    for p in paras:
        if cur and len(cur) + len(p) > CHUNK_LIMIT:
            out.append(cur)
            cur = ''
        cur = (cur + NL + p) if cur else p
    if cur:
        out.append(cur)
    return out


def ingest(pid, info, args):
    out = ROOT / 'web' / 'public' / 'data' / pid
    (out / 'pages').mkdir(parents=True, exist_ok=True)
    chunks, docs, sparse, toc_pages = [], [], [], []
    for di, fn in enumerate(info['files']):
        doc = pymupdf.open(ROOT / 'Manual' / fn)
        docs.append({'file': fn, 'pages': len(doc)})
        for i, page in enumerate(doc):
            if args.limit and i >= args.limit:
                break
            no = i + 1
            label = page.get_label() or str(no)
            heading, body = page_lines(page.get_text(), no)
            if heading == '目录' or sum(1 for x in body if '.....' in x) >= 8 or body_text_dots(body) >= 8:
                toc_pages.append(no)
                continue
            paras = paragraphs(body)
            total = sum(len(p) for p in paras)
            if total < SPARSE_LIMIT:
                sparse.append({'doc': di, 'page': no, 'chars': total, 'images': len(page.get_images())})
            for k, text in enumerate(chunk_paras(paras)):
                chunks.append({'id': f'{di}-{no}-{k}', 'doc': di, 'page': no, 'label': label, 'heading': heading, 'text': text})
            if args.images:
                img = out / 'pages' / f'{di}_{no:04d}.webp'
                if args.force or not img.exists():
                    from PIL import Image
                    pix = page.get_pixmap(matrix=pymupdf.Matrix(ZOOM, ZOOM), alpha=False)
                    Image.frombytes('RGB', (pix.width, pix.height), pix.samples).save(img, 'WEBP', quality=70, method=6)
    index = {'product': pid, 'name': info.get('name', pid), 'version': info.get('version', ''), 'date': info.get('date', ''), 'docs': docs, 'chunks': chunks}
    (out / 'index.json').write_text(json.dumps(index, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    report = {'product': pid, 'chunks': len(chunks), 'toc_pages_skipped': toc_pages, 'sparse_pages': sparse}
    (ROOT / 'reports').mkdir(exist_ok=True)
    (ROOT / 'reports' / f'ingest_{pid}.json').write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding='utf-8')
    lens = [len(c['text']) for c in chunks]
    print(pid, 'docs', docs, 'chunks', len(chunks), 'avg_len', sum(lens) // max(1, len(lens)), 'max_len', max(lens or [0]))
    print('toc pages skipped:', len(toc_pages), 'sparse pages:', len(sparse))
    print('index.json bytes:', (out / 'index.json').stat().st_size)


def model_of(fn, pid):
    m = re.search(r'[A-Za-z]{1,4}-[A-Za-z0-9]+', fn)
    return m.group(0).upper() if m else pid.upper()


def meta_of(short):
    u = short.upper()
    if u.startswith('S'):
        return 'L', 'LUMIX S 全画幅'
    if u.startswith('G'):
        return 'M43', 'LUMIX G 微型四三'
    if u.startswith('L'):
        return 'fixed', 'LUMIX L 固定镜头'
    return 'L', 'LUMIX'


def discover(products):
    known = {f for p in products.values() for f in p['files']}
    added = []
    for pdf in sorted((ROOT / 'Manual').glob('*.pdf')):
        if pdf.name in known:
            continue
        model = model_of(pdf.name, pdf.stem)
        short = re.sub(r'^DC-', '', model, flags=re.I)
        pid = re.sub(r'[^a-z0-9]+', '-', short.lower()).strip('-') or 'product'
        base, k = pid, 2
        while pid in products:
            pid = base + '-' + str(k)
            k += 1
        alias = [model, short]
        if 'M2' in short.upper():
            alias.append(re.sub('M2', 'II', short, flags=re.I))
        mount, series = meta_of(short)
        products[pid] = {'name': '松下 LUMIX ' + short, 'model': model, 'files': [pdf.name], 'version': '', 'date': '', 'category': 'camera', 'mount': mount, 'series': series, 'aliases': alias}
        added.append(pid)
    return added


def main():
    pymupdf.TOOLS.mupdf_display_errors(False)
    ap = argparse.ArgumentParser()
    ap.add_argument('--product')
    ap.add_argument('--images', action='store_true')
    ap.add_argument('--force', action='store_true')
    ap.add_argument('--limit', type=int, default=0)
    args = ap.parse_args()
    pf = ROOT / 'Manual' / 'products.json'
    products = json.loads(pf.read_text(encoding='utf-8'))
    for pid in discover(products):
        print('新登记机型:', pid, products[pid]['files'])
    for pid, info in products.items():
        info.setdefault('model', model_of(info['files'][0], pid))
    pf.write_text(json.dumps(products, ensure_ascii=False, indent=2), encoding='utf-8')
    for pid in ([args.product] if args.product else list(products)):
        ingest(pid, products[pid], args)
    listing = []
    for pid, info in products.items():
        ip = ROOT / 'web' / 'public' / 'data' / pid / 'index.json'
        if ip.exists():
            idx = json.loads(ip.read_text(encoding='utf-8'))
            item = {'id': pid, 'name': info.get('name', pid), 'model': info['model'], 'pages': sum(x['pages'] for x in idx['docs'])}
            for k in ('category', 'mount', 'series', 'aliases', 'version', 'date'):
                if info.get(k):
                    item[k] = info[k]
            listing.append(item)
    (ROOT / 'web' / 'public' / 'data' / 'products.json').write_text(json.dumps(listing, ensure_ascii=False, indent=1), encoding='utf-8')
    print('products.json:', [x['id'] for x in listing])


if __name__ == '__main__':
    main()
